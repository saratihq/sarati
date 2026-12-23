import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import type { FetchLike } from '@sarati/actions-sdk';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { GRANTABLE_SCOPES, TEAM_SCOPES } from '../src/auth/scopes';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService } from '../src/connections/connections.service';
import { AGENT_MODEL_FETCH } from '../src/providers/agent-model-call.provider';
import { SDK_ACTIONS_FETCH } from '../src/providers/sdk-actions.provider';
import { RunsService } from '../src/runs/runs.service';
import type { DagPlan } from '../src/runtime/dag-plan';
import type { DryRun } from '../src/runtime/dry-run';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertAgent, insertApiKey } from './support/api-keys';
import { gmailFake } from './support/gmail-fake';
import { listenOnLoopback } from './support/listen';
import { callWithKey } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'team-dry-run-e2e-secret-key-long-enough';
const TEAM = Object.keys(TEAM_SCOPES);
const WITHOUT_ACCOUNTS = TEAM.filter((scope) => scope !== 'connection:use');
const MAILBOX = 'member@e2e.local';
const HELD_BACK = { dry_run: true, withheld: 'account' };

const gmail = gmailFake({ 'tok-member': MAILBOX, 'tok-inline': 'inline@e2e.local' });
const asked: string[] = [];
const answers = (body: unknown): ReturnType<FetchLike> =>
  Promise.resolve({
    status: 200,
    headers: { forEach: (cb) => cb('application/json', 'content-type') },
    text: () => Promise.resolve(JSON.stringify(body)),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });
const SHOP = 'https://shop.example/orders';
const appFetch: FetchLike = (input, init) => {
  if (String(input) === SHOP) {
    const { authorization } = Object.fromEntries(new Headers(init?.headers as Record<string, string>));
    asked.push(`shop ${init?.method} ${authorization}`);
    return answers({ orders: 2 });
  }
  asked.push(`gmail ${init?.headers?.authorization ?? ''}`);
  return gmail.fetch(input, init);
};
// Claude, in-process: calls its one tool once when it has one, then answers.
const claudeFetch: FetchLike = (_input, init) => {
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
    messages: unknown;
    tools?: Array<{ name: string }>;
  };
  asked.push('claude');
  const [tool] = JSON.stringify(body.messages).includes('tool_result') ? [] : (body.tools ?? []);
  const content = tool
    ? [{ type: 'tool_use', id: 'call-1', name: tool.name, input: {} }]
    : [{ type: 'text', text: 'done' }];
  return answers({ content, usage: { input_tokens: 1, output_tokens: 1 } });
};

const node = (id: string, node_type: string, parameters: Record<string, unknown> = {}) => ({
  id,
  name: id,
  node_type,
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  metadata: {},
});

/** A workflow other workflows may call: its trigger, then `steps` one after another. */
const chain = (name: string, ...steps: Array<ReturnType<typeof node>>): Record<string, unknown> => {
  const nodes = [
    node('trigger', 'orchestr:tool_trigger', { tool_name: name, description: `Runs ${name}`, inputs: [] }),
    ...steps,
  ];
  return {
    version: '1.0',
    name,
    description: '',
    nodes,
    edges: nodes.slice(1).map((to, i) => ({
      id: `e${i}`,
      source_node_id: nodes[i]!.id,
      source_port: 0,
      target_node_id: to.id,
      target_port: 0,
      port_type: 'main',
    })),
    settings: { execution_order: 'v1', extra: {} },
    metadata: { engine: 'orchestr' },
  };
};

const profile = node('profile', 'gmail.get_profile');
const after = node('after', 'text.concat', { texts: ['went on'], separator: '' });

/** A dry run of a team's key or agent reads its person's own accounts only when it may use them. */
describe('a team key’s dry run and its person’s accounts (e2e, real MCP client, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let baseUrl = '';
  let owner: Account;
  let member: Account;
  let team = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const dryRun = async (bearer: string, doc: Record<string, unknown>) => {
    const answer = await callWithKey(baseUrl, bearer, 'orchestr_test_workflow', { workflow_ir: doc });
    expect([answer.isError, answer.content[0]?.text]).toEqual([undefined, expect.any(String)]);
    return answer.structuredContent as { run_id: string; output_summary: Record<string, unknown> } & Record<
      string,
      unknown
    >;
  };
  const teamKey = (scopes: string[]): Promise<string> => insertApiKey(db, member.id, team, { scopes });
  const live = async (doc: Record<string, unknown>): Promise<string> =>
    (
      await http()
        .post('/api/deploy')
        .set({ Authorization: `Bearer ${owner.session}`, 'X-Org-Id': team })
        .send({ workflow_json: doc })
        .expect(201)
    ).body.workflow_id as string;
  const outputsIn = async (workflowId: string): Promise<unknown[]> =>
    (
      await db.query<{ output: unknown }>(
        `SELECT s.output FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id
          WHERE r.workflow_id = $1 AND s.node_id = 'profile' ORDER BY r.started_at`,
        [workflowId],
      )
    ).rows.map((row) => row.output);

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.DBOS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.FERNET_KEY = `${'A'.repeat(43)}=`;
    process.env.PUBLIC_BASE_URL = 'http://127.0.0.1';
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_ACTIONS_FETCH)
      .useValue(appFetch)
      .overrideProvider(AGENT_MODEL_FETCH)
      .useValue(claudeFetch)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

    owner = await insertAccount(db, 'owner', SECRET_KEY);
    member = await insertAccount(db, 'member', SECRET_KEY);
    team = (
      await http()
        .post('/api/orgs')
        .set('Authorization', `Bearer ${owner.session}`)
        .send({ name: 'Team' })
        .expect(201)
    ).body.id as string;
    await addMember(db, team, member.id, 'member');
    const connections = app.get(ConnectionsService);
    await connections.createOAuth2(member.id, 'gmail', {
      access_token: 'tok-member',
      token_type: 'Bearer',
      raw: {},
    });
    await connections.createToken(member.id, {
      provider: 'claude',
      credential: { api_key: 'sk-ant-member' },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.LOCAL_AUTH_ENABLED = 'false';
    delete process.env.PUBLIC_BASE_URL;
  }, 60_000);

  beforeEach(() => {
    asked.length = 0;
  });

  it('reads from no account without the permission, says so on the step, and goes on, for a key and an agent', async () => {
    for (const bearer of [
      await teamKey(WITHOUT_ACCOUNTS),
      (await insertAgent(db, member.id, team, { scopes: WITHOUT_ACCOUNTS })).token,
    ]) {
      const { output_summary } = await dryRun(bearer, chain('reads', profile, after));
      expect(output_summary.profile).toEqual({
        ...HELD_BACK,
        skipped: expect.stringContaining('may not use'),
      });
      expect(output_summary.after).toBe('went on');
      expect(asked).toEqual([]);
    }
  });

  it('still sends a web request that only reads, with what is typed into its headers, and holds back one that changes something', async () => {
    const ask = (id: string, method: string) =>
      node(id, 'http.send_request', {
        method,
        url: SHOP,
        headers: { Authorization: 'Bearer typed-in' },
      });
    const { output_summary } = await dryRun(
      await teamKey(WITHOUT_ACCOUNTS),
      chain('asks', ask('look', 'GET'), ask('order', 'POST'), after),
    );
    expect(output_summary).toMatchObject({
      look: { body: { orders: 2 } },
      order: { dry_run: true, withheld: 'write' },
      after: 'went on',
    });
    expect(asked).toEqual(['shop GET Bearer typed-in']);
  });

  it('says the same whether or not its person has such an account', async () => {
    const key = await teamKey(WITHOUT_ACCOUNTS);
    const marker = async (nodeType: string): Promise<unknown> =>
      (await dryRun(key, chain('probe', node('probe', nodeType)))).output_summary.probe;
    expect(await marker('slack.list_channels')).toEqual(await marker('gmail.get_profile'));
  });

  it('reads them with the permission, as a person’s and a personal key’s dry run does without being asked', async () => {
    const [mine, personal] = [
      await teamKey(TEAM),
      await insertApiKey(db, member.id, member.personalOrg, { scopes: [...GRANTABLE_SCOPES] }),
    ];
    for (const bearer of [mine, personal]) {
      const { output_summary } = await dryRun(bearer, chain('reads', profile));
      expect(JSON.stringify(output_summary.profile)).toContain(MAILBOX);
    }
    const signedIn = await http()
      .post('/api/runs/from-ir')
      .set({ Authorization: `Bearer ${member.session}`, 'X-Org-Id': team })
      .send({ workflow_ir: chain('reads', profile), dry_run: true })
      .expect(201);
    expect(JSON.stringify(signedIn.body.outputs.profile)).toContain(MAILBOX);
    expect(asked).toEqual(Array(3).fill('gmail Bearer tok-member'));
  });

  it('holds an AI step back whole, its model’s key and its tools’ accounts alike', async () => {
    const think = node('think', 'orchestr:agent', { system_prompt: 'Look.', input: 'Whose?', max_steps: 3 });
    const doc = chain('thinks', think, after);
    const withTool = {
      ...doc,
      nodes: [...(doc.nodes as unknown[]), profile],
      edges: [
        ...(doc.edges as unknown[]),
        {
          id: 'tool',
          source_node_id: 'think',
          source_port: 0,
          target_node_id: 'profile',
          target_port: 0,
          port_type: 'tool',
        },
      ],
    };
    const held = await dryRun(await teamKey(WITHOUT_ACCOUNTS), withTool);
    expect(held.output_summary).toMatchObject({ think: HELD_BACK, after: 'went on' });
    expect(asked).toEqual([]);

    const allowed = await dryRun(await teamKey(TEAM), withTool);
    expect(allowed.output_summary.think).toMatchObject({ text: 'done' });
    expect(asked).toEqual(['claude', 'gmail Bearer tok-member', 'claude']);
  });

  it('keeps to it in a workflow called by a called workflow', async () => {
    const inner = await live(chain('inner', profile, after));
    const outer = await live(chain('outer', node('call', 'orchestr:call_workflow', { workflow_id: inner })));
    const caller = chain('caller', node('call', 'orchestr:call_workflow', { workflow_id: outer }));

    await dryRun(await teamKey(WITHOUT_ACCOUNTS), caller);
    expect(await outputsIn(inner)).toEqual([expect.objectContaining(HELD_BACK)]);
    expect(asked).toEqual([]);

    await dryRun(await teamKey(TEAM), caller);
    expect(JSON.stringify((await outputsIn(inner))[1])).toContain(MAILBOX);
  });

  it('holds back a step or an AI step handed a credential in the plan, and any dry run whose choice is lost', async () => {
    const plan = (auth?: unknown): DagPlan => ({
      id: 'typed-in',
      nodes: [
        { kind: 'action', id: 'profile', actionId: 'gmail.get_profile', props: {}, guards: [], auth },
        {
          kind: 'agent',
          id: 'think',
          systemPrompt: 'Answer.',
          model: { provider: 'claude', model: 'claude-opus-4-8' },
          maxSteps: 2,
          input: 'Say hi',
          inputLiteral: true,
          auth: auth && { api_key: 'sk-ant-inline' },
          tools: [],
          guards: [],
        },
      ],
    });
    const run = async (dry: unknown, auth?: unknown): Promise<Record<string, unknown>> =>
      (
        await app.get(RunsService).runExecutable(plan(auth), {
          externalUserId: member.id,
          runId: randomUUID(),
          startedBy: null,
          initialScope: { trigger: {} },
          dryRun: dry as DryRun,
        })
      ).outputs;

    const inline = { access_token: 'tok-inline' };
    for (const [dry, auth] of [
      [{ readsAccounts: false }, inline],
      [true, undefined],
      [{}, undefined],
      ['yes', inline],
    ]) {
      expect(await run(dry, auth)).toMatchObject({ profile: HELD_BACK, think: HELD_BACK });
    }
    expect(asked).toEqual([]);
    expect(await run({ readsAccounts: true }, inline)).toMatchObject({ think: { text: 'done' } });
    expect(asked.sort()).toEqual(['claude', 'gmail Bearer tok-inline']);
  });

  it('is offered no confirmation of a real run, which it could never use, while a personal key is', async () => {
    const doc = chain('says', after);
    expect(await dryRun(await teamKey(TEAM), doc)).not.toHaveProperty('confirmation_token');
    const personal = await insertApiKey(db, member.id, member.personalOrg, { scopes: [...GRANTABLE_SCOPES] });
    expect(await dryRun(personal, doc)).toHaveProperty('confirmation_token', expect.any(String));
  });
});

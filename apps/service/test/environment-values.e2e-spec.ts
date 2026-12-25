import { isDeepStrictEqual } from 'node:util';

import type { INestApplication } from '@nestjs/common';
import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { FetchLike } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { valuesAt } from '../src/environments/run-values';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { ScriptedAgentModel } from '../src/runtime/agent.testkit';
import { AGENT_MODEL_CALL } from '../src/runtime/agent';
import { RunRecorderService } from '../src/runtime/run-recorder.service';
import { SDK_POLLING_FETCH } from '../src/providers/sdk-polling.provider';
import { TriggersService } from '../src/triggers/triggers.service';
import { type Account, addMember, insertAccount } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { ir, irEdge, irNode } from './support/golden-docs';
import { listenOnLoopback } from './support/listen';
import { bounded, lockProbes } from './support/lock-probes';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-environment-values';
// Loopback, so the SDK's SSRF guard skips its DNS lookup; `feedFetch` answers the request itself.
const FEED_URL = 'http://127.0.0.1/items';
const SAYS = { texts: ['to ', '{{$vars.channel}}'], separator: '' };
const NOT_SET = (where: string): string =>
  `Workflow can't run: ${where} has no value for the variable "channel", which "say" uses`;

let feed: unknown[] = [];
const feedFetch: FetchLike = () =>
  Promise.resolve({
    status: 200,
    headers: { forEach: (cb) => cb('application/json', 'content-type') },
    text: () => Promise.resolve(JSON.stringify(feed)),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });

/** A workflow of `trigger` whose one step says where the variable `channel` sends it. */
const says = (trigger: string, parameters: Record<string, unknown> = {}) => ({
  ...ir(
    [
      { ...irNode('trigger', trigger, parameters), metadata: { trigger: true } },
      irNode('say', 'text.concat', SAYS),
    ],
    [irEdge('trigger', 'say')],
  ),
  name: `says ${trigger}`,
});

/** {@link says} `ref` first, and the variable where that has no value. */
const saysOr = (ref: string) => {
  const doc = JSON.stringify(says('orchestr:webhook'));
  return JSON.parse(doc.replace('$vars.channel', `${ref} ?? $vars.channel`)) as ReturnType<typeof says>;
};

const TOOL = {
  tool_name: 'say_where',
  description: 'Says where.',
  inputs: [{ name: 'who', type: 'string', description: 'who', required: false }],
};

interface RunRow {
  id: string;
  run_id: string;
  status: string;
  error: string | null;
  source: string | null;
  environment: string | null;
  vars: unknown;
  outputs: unknown;
}

describe("a run's values are its environment's (e2e, isolated DB, DBOS on)", () => {
  let app: INestApplication;
  let db: Client;
  let owner: Account;
  let member: Account;
  let n = 0;

  /** A workspace of the owner's with one member, and its environments' ids by name. */
  interface Team {
    org: string;
    env: Record<string, string>;
  }

  const probes = lockProbes(
    () => app,
    () => db,
  );
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (token: string, org: string, r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${token}`).set('X-Org-Id', org);
  const post = (t: Team, path: string, body: object, token = owner.session): request.Test =>
    as(token, t.org, http().post(path)).send(body);
  const get = (t: Team, path: string, token = owner.session): request.Test =>
    as(token, t.org, http().get(path));

  const envsOf = async (org: string): Promise<Record<string, string>> => {
    const { rows } = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM environments WHERE org_id = $1`,
      [org],
    );
    return Object.fromEntries(rows.map(({ id, name }) => [name, id]));
  };
  const team = async (): Promise<Team> => {
    const org = (await app.get(OrgManagementService).createOrg(owner.id, `Values ${++n}`)).id;
    await addMember(db, org, member.id, 'member');
    return { org, env: await envsOf(org) };
  };

  /** The team's variable `channel`, with a value under Default and one in each environment named. */
  const channel = async (
    t: Team,
    { byDefault, ...inEach }: { byDefault?: string; production?: string; staging?: string },
  ): Promise<void> => {
    await post(t, '/api/variables', {
      name: 'channel',
      type: 'text',
      ...(byDefault === undefined ? {} : { default_value: byDefault }),
      values: Object.fromEntries(Object.entries(inEach).map(([name, value]) => [t.env[name]!, value])),
    }).expect(201);
  };
  const setValue = (t: Team, value: object): request.Test =>
    as(owner.session, t.org, http().patch('/api/variables/channel')).send(value);

  /** Takes a variable's value in production away as nothing in the service does while a live version reads it. */
  const loseValue = async (t: Team, name = 'channel'): Promise<void> => {
    await db.query(
      `DELETE FROM workspace_var_values WHERE org_id = $1 AND name = $3 AND environment_id = $2`,
      [t.org, t.env.production, name],
    );
  };
  const liveWithout = async (t: Team, doc: object): Promise<string> => {
    await setValue(t, { values: { [t.env.production!]: '#gone' } }).expect(200);
    const wf = await deploy(t, doc);
    await loseValue(t);
    return wf;
  };

  const deploy = async (t: Team, doc: object): Promise<string> =>
    (await post(t, '/api/deploy', { workflow_json: doc }).expect(201)).body.workflow_id as string;

  const promote = async (t: Team, workflowId: string, environment: string): Promise<void> => {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM workflow_versions WHERE workflow_id = $1`,
      [workflowId],
    );
    const version = { environment_id: t.env[environment], version_id: rows[0]!.id };
    await post(t, `/api/workflows/${workflowId}/promote`, version).expect(201);
  };

  const runsOf = async (workflowId: string): Promise<RunRow[]> =>
    (
      await db.query<RunRow>(
        `SELECT id, run_id, status, error, source, environment, vars, outputs FROM runtime_runs
          WHERE workflow_id = $1 ORDER BY started_at, id`,
        [workflowId],
      )
    ).rows;

  async function eventually<T>(what: string, read: () => Promise<T>, done: (value: T) => boolean) {
    for (let i = 0; i < 300; i++) {
      const value = await read();
      if (done(value)) return value;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`never saw ${what}`);
  }
  const ended = (workflowId: string, count = 1): Promise<RunRow[]> =>
    eventually(
      `${count} ended run(s) of ${workflowId}`,
      () => runsOf(workflowId),
      (runs) => runs.length === count && runs.every((r) => ['completed', 'error'].includes(r.status)),
    );
  const poll = (): Promise<unknown> => app.get(TriggersService).checkAppTriggers();

  async function callTool(key: string, name: string, args: Record<string, unknown>) {
    const { port } = app.getHttpServer().address() as { port: number };
    const client = new McpClient({ name: 'e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    try {
      return await client.callTool({ name, arguments: args });
    } finally {
      await client.close();
    }
  }

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    process.env.DATABASE_URL = url;
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DBOS_ENABLED = 'true';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    member = await insertAccount(db, 'member', SECRET_KEY);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_POLLING_FETCH)
      .useValue(feedFetch)
      .overrideProvider(AGENT_MODEL_CALL)
      .useValue(
        new ScriptedAgentModel([
          { text: 'looking', toolCalls: [{ id: 'c1', name: 'lookup', input: {} }] },
          { text: 'done', toolCalls: [] },
        ]),
      )
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.DBOS_ENABLED = 'false';
  });

  describe('where a run takes them from', () => {
    let t: Team;
    const kept = (run: RunRow | undefined) => ({
      environment: run?.environment,
      vars: run?.vars,
      status: run?.status,
    });

    beforeAll(async () => {
      t = await team();
      await channel(t, { byDefault: '#test', production: '#sales', staging: '#staging' });
    });

    it('a webhook: the environment it is sent to, and none of it in what the run returns', async () => {
      const wf = await deploy(t, says('orchestr:webhook'));
      await promote(t, wf, 'staging');
      for (const env of ['production', 'staging'])
        await http().post(`/api/hooks/${wf}/${env}`).send({}).expect(202);
      const runs = await ended(wf, 2);
      expect(runs.map(kept)).toEqual([
        { environment: 'production', vars: { channel: '#sales' }, status: 'completed' },
        { environment: 'staging', vars: { channel: '#staging' }, status: 'completed' },
      ]);
      expect(runs[0]!.outputs).toEqual({ trigger: expect.anything() as unknown, say: 'to #sales' });
    });

    it('a chat, a polled event and a call by an agent: production', async () => {
      const chat = await deploy(t, says('orchestr:chat'));
      const answer = await http().post(`/api/chat/${chat}/production`).send({ chatInput: 'hi' }).expect(200);
      expect(answer.body.reply).toBe('to #sales');

      feed = [{ id: 'primed' }];
      const polled = await deploy(t, says('http.new_item', { url: FEED_URL }));
      await poll();
      feed = [{ id: 'primed' }, { id: 'one' }];
      await poll();
      expect((await ended(polled)).map(kept)).toEqual([
        { environment: 'production', vars: { channel: '#sales' }, status: 'completed' },
      ]);

      const tool = await deploy(t, says('orchestr:tool_trigger', TOOL));
      const key = await insertApiKey(db, owner.id, t.org, { scopes: ['workflow:call'] });
      const called = await callTool(key, 'say_where', { who: 'ada' });
      expect(JSON.stringify(called.content)).toContain('to #sales');
      expect(JSON.stringify(called)).not.toContain('vars');
      expect((await ended(tool)).map(kept)).toEqual([
        { environment: 'production', vars: { channel: '#sales' }, status: 'completed' },
      ]);
    });

    it('one named behind a ??: the same, where nothing before it has a value', async () => {
      const wf = await deploy(t, saysOr('trigger.body.channel'));
      const sent = `/api/hooks/${wf}/production`;
      await http().post(sent).send({}).expect(202);
      await ended(wf);
      await http().post(sent).send({ channel: '#asked' }).expect(202);
      const runs = await ended(wf, 2);
      expect(runs.map(({ outputs }) => (outputs as { say: unknown }).say)).toEqual([
        'to #sales',
        'to #asked',
      ]);
      expect(runs.map(({ vars }) => vars)).toEqual([{ channel: '#sales' }, { channel: '#sales' }]);

      const step = await post(t, '/api/runs/test-step', {
        node: irNode('say', 'text.concat', { ...SAYS, texts: ['to ', '{{trigger.none ?? $vars.channel}}'] }),
        sample_scope: { trigger: {} },
      }).expect(201);
      expect(step.body.outputs.say).toBe('to #test');
    });

    it('the editor, and a test of a step: Default, whatever values the sample brings', async () => {
      const wf = await deploy(t, says('orchestr:webhook'));
      const ran = await post(t, '/api/runs/from-ir', {
        workflow_ir: says('orchestr:webhook'),
        workflow_id: wf,
        trigger_payload: { hello: 1 },
      }).expect(201);
      expect(ran.body.outputs).toEqual({ trigger: { hello: 1 }, say: 'to #test' });
      expect((await ended(wf)).map(kept)).toEqual([
        { environment: null, vars: { channel: '#test' }, status: 'completed' },
      ]);

      const step = await post(t, '/api/runs/test-step', {
        node: { id: 'say', node_type: 'text.concat', name: 'say', parameters: SAYS },
        sample_scope: { trigger: {}, vars$: { channel: '#made-up' } },
      }).expect(201);
      expect(step.body.outputs).toEqual({ trigger: {}, say: 'to #test' });
    });

    it("a test of an AI step: Default, for the step's own words unless they are given, and for its tools", async () => {
      const without = await team();
      const agent = (input: string) =>
        ir(
          [
            irNode('trigger', 'orchestr:webhook', {}),
            irNode('ask', 'orchestr:agent', {
              model: { provider: 'claude', model: 'claude-opus-4-8' },
              max_steps: 5,
              input,
            }),
            irNode('where', 'text.concat', { tool_name: 'lookup', ...SAYS }),
            irNode('after', 'text.concat', { texts: ['{{$vars.not_in_the_test}}'], separator: '' }),
          ],
          [irEdge('trigger', 'ask'), irEdge('ask', 'where', 'tool'), irEdge('ask', 'after')],
        );
      const test = (at: Team, input?: string) =>
        post(at, '/api/runs/test-agent', {
          workflow_ir: agent('{{$vars.task}}'),
          node_id: 'ask',
          ...(input ? { input } : {}),
        });
      const own = await test(t).expect(409);
      expect(own.body).toMatchObject({ variables: ['task'] });
      const tool = await test(without, 'where to?').expect(409);
      expect(tool.body).toMatchObject({ variables: ['channel'] });
      const ran = await test(t, 'where to?').expect(201);
      expect(JSON.stringify(ran.body.outputs)).toContain('to #test');
      expect(Object.keys(ran.body.outputs as object)).toEqual(['ask']);
    });

    it('a test of an AI step whose tool is also a step of the flow: not what it reads as that step', async () => {
      const without = await team();
      await post(without, '/api/variables', { name: 'to', type: 'text' }).expect(201);
      const leaf = {
        ...ir(
          [
            { ...irNode('trigger', 'orchestr:tool_trigger', TOOL), metadata: { trigger: true } },
            irNode('hi', 'text.concat', { texts: ['hi'], separator: '' }),
          ],
          [irEdge('trigger', 'hi')],
        ),
        name: 'greets',
      };
      const both = irNode('both', 'orchestr:call_workflow', {
        tool_name: 'lookup',
        workflow_id: await deploy(without, leaf),
        input: { who: '{{$vars.to}}' },
      });
      const ask = irNode('ask', 'orchestr:agent', {
        model: { provider: 'claude', model: 'claude-opus-4-8' },
        max_steps: 5,
        input: 'where to?',
      });
      const doc = ir(
        [
          irNode('trigger', 'orchestr:webhook', {}),
          irNode('first', 'text.concat', { texts: ['a'], separator: '' }),
          both,
          ask,
        ],
        [
          irEdge('trigger', 'first'),
          irEdge('first', 'both'),
          irEdge('first', 'ask', 'error'),
          irEdge('ask', 'both', 'tool'),
        ],
      );
      const ran = await post(without, '/api/runs/test-agent', { workflow_ir: doc, node_id: 'ask' });
      expect([ran.status, ran.body.detail]).toEqual([201, undefined]);
      const whole = await post(without, '/api/runs/from-ir', { workflow_ir: doc }).expect(409);
      expect(whole.body).toMatchObject({ variables: ['to'] });
    });

    it('"Test this branch": the environment it is tested in, for both sides', async () => {
      const wf = await deploy(t, says('orchestr:webhook'));
      const changed = says('orchestr:webhook');
      changed.nodes[1] = irNode('say', 'text.concat', { ...SAYS, separator: '-' });
      await post(t, `/api/workflows/${wf}/branches`, { name: 'dash' }).expect(201);
      await post(t, `/api/workflows/${wf}/commit`, { workflow_json: changed, branch: 'dash' }).expect(201);
      const review = await post(t, `/api/workflows/${wf}/reviews`, { source_branch: 'dash', title: 'Dash' });
      const tested = await post(t, `/api/workflows/${wf}/reviews/${review.body.id}/test`, {
        environment_id: t.env.staging,
      }).expect(201);
      expect(tested.body.verdict).toBe('green');
      expect((await ended(wf, 2)).map(kept)).toEqual([
        { environment: 'staging', vars: { channel: '#staging' }, status: 'completed' },
        { environment: 'staging', vars: { channel: '#staging' }, status: 'completed' },
      ]);
    });

    it('a plan a caller made: none, and a run whose steps read none keeps none', async () => {
      const plan = {
        id: 'made',
        vars: [{ name: 'channel', node_id: 'say', node_name: 'say' }],
        nodes: [
          {
            kind: 'action',
            id: 'say',
            actionId: 'text.concat',
            props: { texts: ['{{vars$.channel}}'], separator: '' },
          },
        ],
      };
      const answer = await post(t, '/api/runs', { plan, run_id: 'made' });
      expect(JSON.stringify(answer.body)).not.toContain('#');

      const plain = says('orchestr:webhook');
      plain.nodes[1] = irNode('say', 'text.concat', { texts: ['hello'], separator: '' });
      const wf = await deploy(t, plain);
      await http().post(`/api/hooks/${wf}/production`).send({}).expect(202);
      const { rows } = await db.query<{ vars: unknown; plan: object }>(
        `SELECT vars, plan FROM runtime_runs WHERE id = $1`,
        [(await ended(wf))[0]!.id],
      );
      expect(rows[0]!.vars).toBeNull();
      expect(rows[0]!.plan).not.toHaveProperty('vars');
    });
  });

  describe('a value that is not set where the run is', () => {
    let t: Team;
    beforeAll(async () => {
      t = await team();
      await channel(t, { byDefault: '#test', staging: '' });
    });

    it("refuses a webhook's run before any step, recorded once with the reason, which its sender is not told", async () => {
      const wf = await liveWithout(t, says('orchestr:webhook'));
      const refused = await http().post(`/api/hooks/${wf}/production`).send({}).expect(422);
      expect(JSON.stringify(refused.body)).not.toMatch(/channel|say|value/);
      const [run, ...more] = await ended(wf);
      expect(more).toEqual([]);
      expect(run).toMatchObject({
        run_id: refused.body.run_id as string,
        status: 'error',
        error: NOT_SET('production'),
        environment: 'production',
        vars: null,
      });
      const { rows } = await db.query(`SELECT 1 FROM runtime_run_steps WHERE run_id = $1`, [run!.id]);
      expect(rows).toEqual([]);
    });

    it('takes an empty text for a value', async () => {
      const wf = await deploy(t, says('orchestr:webhook'));
      await promote(t, wf, 'staging');
      await http().post(`/api/hooks/${wf}/staging`).send({}).expect(202);
      expect((await ended(wf)).map((r) => [r.status, r.vars])).toEqual([['completed', { channel: '' }]]);
    });

    it("tells a chat's visitor that it failed and not why, and records why", async () => {
      const wf = await liveWithout(t, says('orchestr:chat'));
      const answer = await http().post(`/api/chat/${wf}/production`).send({ chatInput: 'hi' });
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(answer.body)).not.toMatch(/channel|value/);
      expect((await ended(wf)).map((r) => r.error)).toEqual([NOT_SET('production')]);
    });

    it('leaves one failed run of a polled event and goes on: the next event is seen, and the first never again', async () => {
      feed = [{ id: 'primed' }];
      const wf = await liveWithout(t, says('http.new_item', { url: FEED_URL }));
      await poll();
      feed = [{ id: 'primed' }, { id: 'one' }];
      await poll();
      await poll();
      expect((await ended(wf)).map((r) => r.error)).toEqual([NOT_SET('production')]);

      await setValue(t, { values: { [t.env.production!]: '#sales' } }).expect(200);
      feed = [...feed, { id: 'two' }];
      await poll();
      const runs = await ended(wf, 2);
      expect(runs.map((r) => [r.status, r.vars])).toEqual([
        ['error', null],
        ['completed', { channel: '#sales' }],
      ]);
      await loseValue(t);
    });

    it('tells an agent the name that is missing and no value, and gives a key that can only call none of the run', async () => {
      await post(t, '/api/variables', {
        name: 'team',
        type: 'text',
        values: { [t.env.production!]: 'a value of no concern' },
      }).expect(201);
      const doc = says('orchestr:tool_trigger', TOOL);
      doc.nodes[1] = irNode('say', 'text.concat', { ...SAYS, texts: ['{{$vars.team}} {{$vars.channel}}'] });
      const wf = await liveWithout(t, doc);
      const key = await insertApiKey(db, owner.id, t.org, { scopes: ['workflow:call'] });
      const failed = await callTool(key, 'say_where', { who: 'ada' });
      expect(failed.isError).toBe(true);
      expect(JSON.stringify(failed)).toContain('no value for the variable');
      expect(JSON.stringify(failed)).not.toContain('a value of no concern');
      const [run] = await ended(wf);
      expect((await get(t, `/api/runs/${run!.run_id}`, key)).status).toBe(403);
    });

    it("tells a personal workspace's key the same: production's value, then the missing name alone, and none of the run", async () => {
      const own = { org: owner.personalOrg, env: await envsOf(owner.personalOrg) };
      const desk = { default_value: 'the test desk', values: { [own.env.production!]: 'the real desk' } };
      await post(own, '/api/variables', { name: 'desk', type: 'text', ...desk }).expect(201);
      const doc = says('orchestr:tool_trigger', TOOL);
      doc.nodes[1] = irNode('say', 'text.concat', { ...SAYS, texts: ['to {{$vars.desk}}'] });
      const wf = await deploy(own, doc);
      const key = await insertApiKey(db, owner.id, own.org, { scopes: ['workflow:invoke'] });
      const called = await callTool(key, 'say_where', { who: 'ada' });
      expect(JSON.stringify(called.content)).toContain('to the real desk');
      expect(JSON.stringify(called)).not.toContain('vars');

      await loseValue(own, 'desk');
      const failed = await callTool(key, 'say_where', { who: 'ada' });
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent).toMatchObject({
        error: `Workflow can't run: production has no value for the variable "desk", which "say" uses`,
      });
      expect(JSON.stringify(failed)).not.toMatch(/the (test|real) desk/);
      for (const run of await ended(wf, 2)) {
        expect((await get(own, `/api/runs/${run.run_id}`, key)).status).toBe(403);
      }
    });

    it('refuses a run from the editor and a test of a step by name', async () => {
      const without = await team();
      await channel(without, { production: '#sales' });
      const ran = await post(without, '/api/runs/from-ir', { workflow_ir: says('orchestr:webhook') }).expect(
        409,
      );
      expect(ran.body).toMatchObject({
        code: 'variables_not_set',
        variables: ['channel'],
        detail: NOT_SET('Default'),
      });
      const behind = await post(without, '/api/runs/from-ir', { workflow_ir: saysOr('trigger.none') });
      expect([behind.status, behind.body.detail]).toEqual([409, NOT_SET('Default')]);
      const step = await post(without, '/api/runs/test-step', {
        node: { id: 'say', node_type: 'text.concat', name: 'say', parameters: SAYS },
      }).expect(409);
      expect(step.body.detail).toBe('Default has no value for the variable "channel", which "say" uses');
    });

    it('refuses "Test this branch" with no run and no verdict', async () => {
      const wf = await deploy(t, says('orchestr:webhook'));
      const changed = says('orchestr:webhook');
      changed.nodes[1] = irNode('say', 'text.concat', { ...SAYS, separator: '-' });
      await post(t, `/api/workflows/${wf}/branches`, { name: 'dash' }).expect(201);
      await post(t, `/api/workflows/${wf}/commit`, { workflow_json: changed, branch: 'dash' }).expect(201);
      const review = await post(t, `/api/workflows/${wf}/reviews`, { source_branch: 'dash', title: 'Dash' });
      const path = `/api/workflows/${wf}/reviews/${review.body.id}`;
      const tested = await post(t, `${path}/test`, { environment_id: t.env.production }).expect(409);
      expect(tested.body).toMatchObject({ code: 'variables_not_set', variables: ['channel'] });
      expect(await runsOf(wf)).toEqual([]);
      const { rows } = await db.query(`SELECT 1 FROM review_test_results WHERE review_id = $1`, [
        review.body.id,
      ]);
      expect(rows).toEqual([]);
    });

    it('ends a run recorded before and never started when its start comes again, and no run of another workflow', async () => {
      const without = await team();
      await channel(without, { production: '#sales' });
      const [mine, other] = [
        await deploy(without, says('orchestr:webhook')),
        await deploy(without, says('orchestr:webhook')),
      ];
      const left = (id: string) =>
        db.query(
          `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, plan, status, started_at, workflow_id, org_id, source, dry_run)
           VALUES ($1, $2, $3, 'p', '{"id":"p","nodes":[]}', 'running', now(), $4, $5, 'webhook', false)`,
          [`${owner.id}:${id}`, id, owner.id, id === 'mine' ? mine : other, without.org],
        );
      const start = (run_id: string) =>
        post(without, '/api/runs/from-ir', {
          workflow_ir: says('orchestr:webhook'),
          workflow_id: mine,
          run_id,
        });
      await left('mine');
      await left('other');
      expect((await start('mine').expect(409)).body).toMatchObject({
        detail: NOT_SET('Default'),
        code: 'variables_not_set',
        run_id: 'mine',
      });
      await start('other').expect(409);
      // The run on the id is deleted right after it was found there.
      jest.spyOn(app.get(RunRecorderService), 'runRefused').mockResolvedValueOnce(false);
      await start('gone').expect(409);
      expect((await runsOf(mine)).map((r) => [r.status, r.error])).toEqual([['error', NOT_SET('Default')]]);
      expect((await runsOf(other)).map((r) => [r.status, r.error])).toEqual([['running', null]]);
    });

    it('gives a start sent again the values of now, unless its run began', async () => {
      const at = await team();
      await channel(at, { production: '#sales' });
      const wf = await deploy(at, says('orchestr:webhook'));
      const start = (run_id: string) =>
        post(at, '/api/runs/from-ir', { workflow_ir: says('orchestr:webhook'), workflow_id: wf, run_id });
      await start('refused').expect(409);
      await db.query(
        `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, plan, status, started_at, workflow_id, org_id, source, dry_run, vars)
         VALUES ($1, 'unbegun', $2, 'p', '{"id":"p","nodes":[]}', 'running', now(), $3, $4, 'api', false, '{"channel":"#old"}')`,
        [`${owner.id}:unbegun`, owner.id, wf, at.org],
      );
      await setValue(at, { default_value: '#now' }).expect(200);
      expect((await start('refused').expect(201)).body.outputs.say).toBe('to #now');
      expect((await start('unbegun').expect(201)).body.outputs.say).toBe('to #now');

      for (const value of ['#later', null]) {
        await setValue(at, { default_value: value }).expect(200);
        expect((await start('refused').expect(201)).body.outputs.say).toBe('to #now');
      }
      const runs = await ended(wf, 2);
      expect(runs.map((r) => [r.status, r.vars])).toEqual([
        ['completed', { channel: '#now' }],
        ['completed', { channel: '#now' }],
      ]);
    });

    it('fails the admission when the refusal can not be recorded, so that the event comes again', async () => {
      feed = [{ id: 'primed' }];
      const wf = await liveWithout(t, says('http.new_item', { url: FEED_URL }));
      await poll();
      feed = [{ id: 'primed' }, { id: 'one' }];
      await db.query(
        `ALTER TABLE runtime_runs ADD CONSTRAINT e2e_no_refusal CHECK (status <> 'error') NOT VALID`,
      );
      await poll().finally(() => db.query(`ALTER TABLE runtime_runs DROP CONSTRAINT e2e_no_refusal`));
      expect(await runsOf(wf)).toEqual([]);
      await poll();
      expect((await ended(wf)).map((r) => r.error)).toEqual([NOT_SET('production')]);
    });
  });

  it('reads back with its variables apart: in no step name, in no step of their own, and beside no output left out', async () => {
    const t = await team();
    await channel(t, { production: '#sales' });
    const doc = says('orchestr:webhook');
    doc.nodes[1] = { ...doc.nodes[1]!, name: 'Tell {{$vars.channel}}' };
    const wf = await deploy(t, doc);
    await http().post(`/api/hooks/${wf}/production`).send({}).expect(202);
    const [run] = await ended(wf);
    const path = `/api/runs/${encodeURIComponent(run!.id)}`;

    const { variables, ...rest } = (await get(t, `${path}?step_outputs=false`).expect(200)).body;
    expect(variables).toEqual({ channel: '#sales' });
    expect(rest.steps).toMatchObject([{ step_key: 'say', name: 'Tell {{$vars.channel}}' }]);
    expect(JSON.stringify(rest)).not.toMatch(/#sales|vars\$/);

    const whole = (await get(t, path).expect(200)).body;
    expect(whole).toMatchObject({ variables, outputs: { say: 'to #sales' } });
    expect(JSON.stringify(whole)).not.toContain('vars$');
    const output = (step: string) => get(t, `${path}/step-output?step_key=${encodeURIComponent(step)}`);
    expect((await output('say').expect(200)).body.output).toBe('to #sales');
    await output('vars$').expect(404);
  });

  describe('a Code step', () => {
    const TELLS = 'return { to: $vars.channel, all: $vars, steps: Object.keys(steps) };';
    const tells = (code: string) =>
      ir(
        [irNode('trigger', 'orchestr:webhook', {}), irNode('code', 'orchestr:code', { code })],
        [irEdge('trigger', 'code')],
      );
    const two = async (): Promise<Team> => {
      const t = await team();
      await channel(t, { byDefault: '#test', production: '#sales' });
      await post(t, '/api/variables', { name: 'only_default', type: 'number', default_value: 0 }).expect(201);
      return t;
    };

    it('reads every one set where the run is, which the run lists, and hands none on with the other steps', async () => {
      const t = await two();
      const wf = await deploy(t, tells(TELLS));
      await http().post(`/api/hooks/${wf}/production`).send({}).expect(202);
      const [run] = await ended(wf);
      expect(run).toMatchObject({ status: 'completed', vars: { channel: '#sales' } });
      expect(run!.outputs).toMatchObject({
        code: { to: '#sales', all: { channel: '#sales' }, steps: ['trigger'] },
      });
      expect(run!.outputs).not.toHaveProperty(['vars$']);

      const byDefault = { channel: '#test', only_default: 0 };
      const ran = await post(t, '/api/runs/from-ir', {
        workflow_ir: tells(TELLS),
        trigger_payload: {},
      }).expect(201);
      expect(ran.body.outputs.code).toEqual({ to: '#test', all: byDefault, steps: ['trigger'] });
      const step = await post(t, '/api/runs/test-step', {
        node: irNode('code', 'orchestr:code', { code: TELLS }),
        sample_scope: { trigger: {}, vars$: { channel: '#made-up' } },
      }).expect(201);
      expect(step.body.outputs.code).toEqual({ to: '#test', all: byDefault, steps: ['trigger'] });
    });

    it('fails where it reads one that is not set, which neither the start nor a version going live asks for', async () => {
      const t = await two();
      const wf = await deploy(t, tells('return $vars.only_default;'));
      await http().post(`/api/hooks/${wf}/production`).send({}).expect(202);
      const [run] = await ended(wf);
      expect(run).toMatchObject({ status: 'error', vars: { channel: '#sales' } });
      expect(run!.error).toContain('This run has no value for the variable "only_default"');
      await as(owner.session, t.org, http().delete('/api/variables/only_default')).expect(200);

      const ran = await post(t, '/api/runs/from-ir', {
        workflow_ir: ir(
          [
            irNode('trigger', 'orchestr:webhook', {}),
            irNode('say', 'text.concat', { texts: ['{{$vars.gone}}'], separator: '' }),
            irNode('code', 'orchestr:code', { code: TELLS }),
          ],
          [irEdge('trigger', 'say'), irEdge('say', 'code')],
        ),
      }).expect(409);
      expect(ran.body).toMatchObject({ variables: ['gone'] });
    });

    it('in a called workflow reads the values its run settled on, and those of its caller over them', async () => {
      const t = await two();
      const toolTrigger = {
        ...irNode('trigger', 'orchestr:tool_trigger', TOOL),
        metadata: { trigger: true },
      };
      const leaf = await deploy(t, {
        ...ir(
          [toolTrigger, irNode('code', 'orchestr:code', { code: 'return $vars;' })],
          [irEdge('trigger', 'code')],
        ),
        name: 'leaf',
      });
      const call = (id: string) => irNode(id, 'orchestr:call_workflow', { workflow_id: leaf, input: {} });
      const caller = ir(
        [
          irNode('trigger', 'orchestr:webhook', {}),
          irNode('say', 'text.concat', SAYS),
          call('first'),
          call('second'),
        ],
        [irEdge('trigger', 'say'), irEdge('say', 'first'), irEdge('first', 'second')],
      );
      await db.query(`
        CREATE FUNCTION change_all() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          UPDATE workspace_vars SET default_value = CASE name WHEN 'channel' THEN '"#later"' ELSE '7' END::jsonb
           WHERE org_id = NEW.org_id;
          INSERT INTO workspace_vars (org_id, name, type, default_value) VALUES (NEW.org_id, 'added', 'text', '"new"')
            ON CONFLICT DO NOTHING;
          RETURN NULL; END $$;
        CREATE TRIGGER change_all AFTER INSERT ON runtime_runs FOR EACH ROW
          WHEN (NEW.workflow_id = '${leaf}') EXECUTE FUNCTION change_all()`);
      try {
        const ran = await post(t, '/api/runs/from-ir', { workflow_ir: caller }).expect(201);
        const before = { channel: '#test', only_default: 0 };
        expect(ran.body.outputs).toMatchObject({ first: before, second: { ...before, added: 'new' } });
        expect((await ended(leaf, 2)).map(({ vars }) => vars)).toEqual([before, { ...before, added: 'new' }]);
      } finally {
        await db.query(`DROP FUNCTION change_all() CASCADE`);
      }
    });
  });

  describe('a workflow a step calls', () => {
    const called = { texts: ['{{$vars.channel}}', '{{$vars.footer}}'], separator: ' ' };
    const callable = (tool_name: string, step: ReturnType<typeof irNode>) => ({
      ...ir(
        [{ ...irNode('trigger', 'orchestr:tool_trigger', TOOL), metadata: { trigger: true } }, step],
        [irEdge('trigger', step.id)],
      ),
      name: tool_name,
    });
    const call = (workflow_id: string) =>
      irNode('call', 'orchestr:call_workflow', { workflow_id, input: {} });
    const footer = (t: Team, value: string): request.Test =>
      as(owner.session, t.org, http().patch('/api/variables/footer')).send({
        default_value: `${value} test`,
        values: { [t.env.production!]: value },
      });

    /** `channel` and `footer` under Default and in production, and a live workflow that says both. */
    const saysBoth = async (t: Team): Promise<string> => {
      await channel(t, { byDefault: '#test', production: '#sales' });
      await post(t, '/api/variables', { name: 'footer', type: 'text' }).expect(201);
      await footer(t, 'Regards').expect(200);
      return deploy(t, callable('leaf', irNode('both', 'text.concat', called)));
    };

    it("gets its caller's variables, through one that reads none as well, and the value of now for one its caller lacks", async () => {
      const t = await team();
      const leaf = await saysBoth(t);
      const between = await deploy(t, callable('between', call(leaf)));
      const caller = await deploy(
        t,
        ir(
          [
            irNode('trigger', 'orchestr:webhook', {}),
            irNode('approve', 'orchestr:wait_for_event', { topic: 'ok' }),
            irNode('say', 'text.concat', SAYS),
            call(between),
          ],
          [irEdge('trigger', 'approve'), irEdge('approve', 'say'), irEdge('say', 'call')],
        ),
      );
      await http().post(`/api/hooks/${caller}/production`).send({}).expect(202);
      const [waiting] = await eventually(
        'the run to wait',
        () => runsOf(caller),
        ([run]) => run?.status === 'waiting',
      );
      await setValue(t, { values: { [t.env.production!]: '#later' } }).expect(200);
      await footer(t, 'Yours').expect(200);
      const event = { topic: 'ok', payload: {} };
      await post(t, `/api/runs/${encodeURIComponent(waiting!.id)}/events`, event).expect(200);

      const [run] = await ended(caller);
      expect(run).toMatchObject({ status: 'completed', vars: { channel: '#sales' } });
      expect(run!.outputs).toMatchObject({ say: 'to #sales', call: '#sales Yours' });
      expect((await ended(between))[0]).toMatchObject({ vars: null, outputs: { call: '#sales Yours' } });
      const [last] = await ended(leaf);
      expect(last).toMatchObject({ environment: 'production', vars: { channel: '#sales', footer: 'Yours' } });
      for (const { outputs } of [run!, (await ended(between))[0]!, last!]) {
        expect(outputs).not.toHaveProperty(['vars$']);
      }
      const detail = await get(t, `/api/runs/${encodeURIComponent(last!.id)}`).expect(200);
      expect(detail.body.variables).toEqual({ channel: '#sales', footer: 'Yours' });
    });

    it("gets Default's from the editor and from a test of the step, whatever the sample brings, though its version is production's", async () => {
      // A test of a step finds the workflows of the personal workspace.
      const t = { org: owner.personalOrg, env: await envsOf(owner.personalOrg) };
      const leaf = await saysBoth(t);
      const caller = ir([irNode('trigger', 'orchestr:webhook', {}), call(leaf)], [irEdge('trigger', 'call')]);
      const ran = await post(t, '/api/runs/from-ir', { workflow_ir: caller }).expect(201);
      expect(ran.body.outputs).toMatchObject({ call: '#test Regards test' });
      const step = await post(t, '/api/runs/test-step', {
        node: { ...call(leaf), name: 'call' },
        sample_scope: { trigger: {}, vars$: { channel: '#made-up' } },
      }).expect(201);
      expect(step.body.outputs).toEqual({ trigger: {}, call: '#test Regards test' });
    });

    it("is no run where a variable it reads isn't set: the step that calls it fails and names it", async () => {
      const t = await team();
      const leaf = await saysBoth(t);
      await as(owner.session, t.org, http().patch('/api/variables/footer'))
        .send({ default_value: null })
        .expect(200);
      const between = await deploy(t, callable('between', call(leaf)));
      const why = `Workflow "leaf" can't run: Default has no value for the variable "footer", which "both" uses`;
      const caller = ir(
        [irNode('trigger', 'orchestr:webhook', {}), call(between)],
        [irEdge('trigger', 'call')],
      );
      const ran = await post(t, '/api/runs/from-ir', { workflow_ir: caller });
      expect(ran.status).toBeGreaterThanOrEqual(400);
      expect(ran.body.detail).toContain(why);
      expect(ran.body).not.toHaveProperty('variables');
      expect(await runsOf(leaf)).toEqual([]);
      expect((await ended(between)).map((run) => run.error)).toEqual([expect.stringContaining(why)]);
    });

    const says = (id: string, name: string) => irNode(id, 'text.concat', { texts: [name], separator: '' });
    /** A live workflow that says `footer` alone, which is set in production and under Default. */
    const saysFooter = async (t: Team): Promise<string> => {
      await post(t, '/api/variables', { name: 'footer', type: 'text' }).expect(201);
      await footer(t, 'one').expect(200);
      return deploy(t, callable('leaf', says('foot', '{{$vars.footer}}')));
    };
    const calls = (id: string, workflow_id: string) => ({ ...call(workflow_id), id, name: id });
    const waits = (id: string) => irNode(id, 'orchestr:wait_for_event', { topic: id });
    const started = async (
      t: Team,
      caller: string,
    ): Promise<{ id: string; go: (topic: string) => Promise<void> }> => {
      await http().post(`/api/hooks/${caller}/production`).send({}).expect(202);
      const runs = await eventually(
        'the run to wait',
        () => runsOf(caller),
        (found) => found.at(-1)?.status === 'waiting',
      );
      const { id } = runs.at(-1)!;
      const events = `/api/runs/${encodeURIComponent(id)}/events`;
      return {
        id,
        go: async (topic) => void (await post(t, events, { topic, payload: {} }).expect(200)),
      };
    };

    it('reads one value of a variable in every round of a loop that calls it, though it is changed halfway', async () => {
      const t = await team();
      const leaf = await saysFooter(t);
      const caller = await deploy(
        t,
        ir(
          [
            irNode('trigger', 'orchestr:webhook', {}),
            irNode('loop', 'orchestr:loop', { items: '[1, 2, 3]' }),
            waits('ok'),
            calls('call', leaf),
          ],
          [irEdge('trigger', 'loop'), irEdge('loop', 'ok'), irEdge('ok', 'call')],
        ),
      );
      /** One run of the caller, its rounds let go one by one; `halfway` comes after the first. */
      const runThrough = async (before: number, halfway: () => Promise<void>): Promise<string> => {
        const { id, go } = await started(t, caller);
        for (const round of [1, 2, 3]) {
          await eventually(
            `round ${round} to wait`,
            () => runsOf(caller),
            (runs) => runs.at(-1)?.status === 'waiting',
          );
          await go('ok');
          await ended(leaf, before + round);
          if (round === 1) await halfway();
        }
        return id;
      };
      const id = await runThrough(0, async () => void (await footer(t, 'two').expect(200)));
      const rounds = await ended(leaf, 3);
      expect(rounds.map(({ outputs }) => (outputs as { foot: string }).foot)).toEqual(['one', 'one', 'one']);
      expect(rounds.map(({ vars }) => vars)).toEqual(Array(3).fill({ footer: 'one' }));
      expect((await ended(caller))[0]).toMatchObject({ status: 'completed', vars: null });
      expect((await get(t, `/api/runs/${encodeURIComponent(id)}`).expect(200)).body.variables).toBeNull();

      await runThrough(3, () => Promise.resolve());
      expect((await ended(leaf, 6)).slice(3).map(({ vars }) => vars)).toEqual(
        Array(3).fill({ footer: 'two' }),
      );
    });

    /** Holds each statement that settles a value before it finds the run's row, with the value it was sent, while `inside` runs. */
    const settlingHeld = async (inside: (held: (count: number) => Promise<unknown>) => Promise<void>) => {
      await db.query(`
        CREATE FUNCTION hold_settling() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          PERFORM pg_advisory_xact_lock_shared(74); RETURN NULL; END $$;
        CREATE TRIGGER hold_settling BEFORE UPDATE OF called_vars ON runtime_runs
          FOR EACH STATEMENT EXECUTE FUNCTION hold_settling();
        SELECT pg_advisory_lock(74)`);
      try {
        await inside((count) =>
          eventually(
            `${count} call(s) held`,
            async () =>
              (
                await db.query(
                  `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 74 AND NOT granted`,
                )
              ).rows.length,
            (found) => found === count,
          ),
        );
      } finally {
        await db.query(`SELECT pg_advisory_unlock(74); DROP FUNCTION hold_settling() CASCADE`);
      }
    };

    it('reads one value in two calls at the same moment, though each found another one set', async () => {
      const t = await team();
      const leaf = await saysFooter(t);
      const caller = await deploy(
        t,
        ir(
          [
            irNode('trigger', 'orchestr:webhook', {}),
            ...['a', 'b'].flatMap((side) => [waits(side), calls(`call_${side}`, leaf)]),
          ],
          ['a', 'b'].flatMap((side) => [irEdge('trigger', side), irEdge(side, `call_${side}`)]),
        ),
      );
      const { go } = await started(t, caller);
      await settlingHeld(async (held) => {
        await go('a');
        await held(1);
        await footer(t, 'two').expect(200);
        await go('b');
        await held(2);
      });
      const [run] = await ended(caller);
      const { call_a, call_b } = run!.outputs as Record<string, string>;
      expect(['one', 'two']).toContain(call_a);
      expect(call_b).toBe(call_a);
      expect((await ended(leaf, 2)).map(({ vars }) => vars)).toEqual(Array(2).fill({ footer: call_a }));
    });

    it('reads one value in two calls at the same moment of a test, which has no run on record to keep it', async () => {
      const t = await team();
      const leaf = await saysFooter(t);
      const apart = await deploy(t, {
        ...ir(
          [
            { ...irNode('trigger', 'orchestr:tool_trigger', TOOL), metadata: { trigger: true } },
            calls('first', leaf),
            irNode('nap', 'orchestr:wait_for_duration', { amount: 2 / 60, unit: 'minutes' }),
            calls('second', leaf),
          ],
          [irEdge('trigger', 'first'), irEdge('trigger', 'nap'), irEdge('nap', 'second')],
        ),
        name: 'apart',
      });
      let tested: Promise<request.Response> | undefined;
      await settlingHeld(async (held) => {
        tested = post(t, '/api/runs/test-step', { node: calls('call', apart), sample_scope: {} }).then(
          (r) => r,
        );
        await held(1);
        await footer(t, 'two').expect(200);
        await held(2);
      });
      expect((await tested)!.status).toBe(201);
      const [first, second] = await ended(leaf, 2);
      expect(second!.vars).toEqual(first!.vars);
    });

    it('reads one value in a test of a step too, which has no run on record to keep it', async () => {
      const t = await team();
      const leaf = await saysFooter(t);
      const twice = await deploy(t, {
        ...ir(
          [
            { ...irNode('trigger', 'orchestr:tool_trigger', TOOL), metadata: { trigger: true } },
            calls('first', leaf),
            calls('second', leaf),
            says('both', '{{first}} {{second}}'),
          ],
          [irEdge('trigger', 'first'), irEdge('first', 'second'), irEdge('second', 'both')],
        ),
        name: 'twice',
      });
      const tested = async (): Promise<unknown> => {
        const ran = await post(t, '/api/runs/test-step', { node: calls('call', twice), sample_scope: {} });
        return (ran.body.outputs as Record<string, unknown> | undefined)?.call ?? ran.body;
      };
      await db.query(`
        CREATE FUNCTION change_footer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          UPDATE workspace_vars SET default_value = '"two"' WHERE name = 'footer' AND org_id = NEW.org_id;
          RETURN NULL; END $$;
        CREATE TRIGGER change_footer AFTER INSERT ON runtime_runs FOR EACH ROW
          WHEN (NEW.workflow_id = '${leaf}') EXECUTE FUNCTION change_footer()`);
      try {
        expect(await tested()).toBe('one test one test');
        expect(await tested()).toBe('two two');
      } finally {
        await db.query(`DROP FUNCTION change_footer() CASCADE`);
      }
    });

    it('gets the values of now in a run that kept none for those it calls, as one from before they were kept', async () => {
      const t = await team();
      const leaf = await saysFooter(t);
      const caller = await deploy(
        t,
        ir(
          [irNode('trigger', 'orchestr:webhook', {}), waits('ok'), calls('call', leaf)],
          [irEdge('trigger', 'ok'), irEdge('ok', 'call')],
        ),
      );
      const { id, go } = await started(t, caller);
      expect((await db.query(`SELECT called_vars FROM runtime_runs WHERE id = $1`, [id])).rows).toEqual([
        { called_vars: null },
      ]);
      await footer(t, 'two').expect(200);
      await go('ok');
      expect((await ended(caller))[0]!.outputs).toMatchObject({ call: 'two' });
    });

    it('runs where its caller does, so one name has one value in a run', async () => {
      const t = await team();
      const leaf = await saysFooter(t);
      const between = await deploy(t, callable('between', calls('call', leaf)));
      const caller = await deploy(
        t,
        ir([irNode('trigger', 'orchestr:webhook', {}), calls('call', between)], [irEdge('trigger', 'call')]),
      );
      await as(owner.session, t.org, http().patch('/api/variables/footer'))
        .send({ values: { [t.env.staging!]: 'staged' } })
        .expect(200);
      for (const wf of [leaf, between, caller]) await promote(t, wf, 'staging');
      await http().post(`/api/hooks/${caller}/staging`).send({}).expect(202);
      await ended(caller);
      const { rows } = await db.query<{ environment_id: string; org_id: string }>(
        `SELECT DISTINCT environment_id, org_id FROM runtime_runs WHERE workflow_id = ANY($1)`,
        [[leaf, between, caller]],
      );
      expect(rows).toEqual([{ environment_id: t.env.staging, org_id: t.org }]);
      expect((await ended(leaf))[0]).toMatchObject({ vars: { footer: 'staged' } });
    });

    it('reads none another run settled, as a workflow in no workspace', async () => {
      const t = await team();
      const leaf = await saysFooter(t);
      const orphan = await deploy(t, callable('orphan', says('foot', '{{$vars.footer}}')));
      await db.query(`UPDATE workflows SET org_id = NULL WHERE id = $1`, [orphan]);
      const caller = ir(
        [irNode('trigger', 'orchestr:webhook', {}), calls('first', leaf), calls('second', orphan)],
        [irEdge('trigger', 'first'), irEdge('first', 'second')],
      );
      const ran = await post(t, '/api/runs/from-ir', { workflow_ir: caller });
      expect(ran.body.detail).toContain(
        `Workflow "orphan" can't run: this workspace has no variable "footer"`,
      );
      expect(await ended(leaf)).toMatchObject([{ status: 'completed' }]);
      expect(await runsOf(orphan)).toEqual([]);
    });

    it.each([
      ['settled for the run it belongs to', 'called_vars IS NULL'],
      ['recorded', `source <> 'sub_workflow'`],
    ])('starts no step when the variables it is given can not be %s', async (_, check) => {
      const t = await team();
      const leaf = await saysBoth(t);
      const caller = ir([irNode('trigger', 'orchestr:webhook', {}), call(leaf)], [irEdge('trigger', 'call')]);
      await db.query(`ALTER TABLE runtime_runs ADD CONSTRAINT not_kept CHECK (${check}) NOT VALID`);
      try {
        const ran = await post(t, '/api/runs/from-ir', { workflow_ir: caller });
        expect(ran.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(ran.body)).toContain('not_kept');
        expect(await runsOf(leaf)).toEqual([]);
      } finally {
        await db.query(`ALTER TABLE runtime_runs DROP CONSTRAINT not_kept`);
      }
    });
  });

  describe('a version going live as a value it reads is taken away', () => {
    type Sent = Promise<request.Response>;
    interface Door {
      goLive: (t: Team, wf: string) => Sent;
      /** What the version's way in answers where the value is gone. */
      refused: { status: number; body: object };
    }
    const promoting: Door = {
      goLive: async (t, wf) => {
        const { rows } = await db.query<{ id: string }>(
          `SELECT id FROM workflow_versions WHERE workflow_id = $1`,
          [wf],
        );
        const body = { environment_id: t.env.production, version_id: rows[0]!.id };
        return post(t, `/api/workflows/${wf}/promote`, body).then((res) => res);
      },
      refused: { status: 409, body: { code: 'variables_not_set' } },
    };
    const creating: Door = {
      goLive: (t) => post(t, '/api/deploy', { workflow_json: says('orchestr:webhook') }).then((res) => res),
      refused: { status: 201, body: { is_live: false } },
    };
    const clear = (t: Team): Sent =>
      setValue(t, { values: { [t.env.production!]: null } }).then((res) => res);
    const remove = (t: Team): Sent =>
      as(owner.session, t.org, http().delete('/api/variables/channel')).then((res) => res);

    const liveIn = async (t: Team): Promise<number> =>
      (
        await db.query(
          `SELECT 1 FROM workflow_env_pointers p JOIN workflows w ON w.id = p.workflow_id WHERE w.org_id = $1`,
          [t.org],
        )
      ).rows.length;
    const ready = async (): Promise<{ t: Team; wf: string }> => {
      const t = await team();
      await channel(t, { production: '#sales' });
      const made = await post(t, '/api/deploy', { workflow_json: says('orchestr:webhook'), live: false });
      return { t, wf: made.body.workflow_id as string };
    };

    const pairs: Array<[string, Door, string, (t: Team) => Sent, RegExp]> = [
      ['a promote', promoting, 'its clear', clear, /^\s*DELETE FROM workspace_var_values /],
      ['a promote', promoting, 'its delete', remove, /^\s*DELETE FROM workspace_vars /],
      ['a new workflow', creating, 'its clear', clear, /^\s*DELETE FROM workspace_var_values /],
      ['a new workflow', creating, 'its delete', remove, /^\s*DELETE FROM workspace_vars /],
    ];

    it.each(pairs)('%s first and is refused', async (_way, { goLive }, _what, take) => {
      const { t, wf } = await ready();
      const hold = bounded(probes.holdQuery(/ FROM workspace_vars .* FOR SHARE/, 'after'), 'going live');
      try {
        const went = goLive(t, wf);
        await hold.arrived;
        const taken = take(t);
        await probes.lockWaiters(1, { until: taken });
        hold.release();
        expect((await went).status).toBe(201);
        expect(await taken).toMatchObject({ status: 409, body: { code: 'variable_in_use' } });
      } finally {
        hold.restore();
      }
      expect(await liveIn(t)).toBe(1);
      expect((await get(t, '/api/variables')).body.variables).toMatchObject([
        { values: { [t.env.production!]: '#sales' } },
      ]);
    });

    it.each(pairs)('%s after %s%s waits and is refused', async (_way, door, _what, take, statement) => {
      const { t, wf } = await ready();
      const hold = bounded(probes.holdQuery(statement, 'after'), 'taking the value away');
      try {
        const taken = take(t);
        await hold.arrived;
        const went = door.goLive(t, wf);
        await probes.lockWaiters(1, { until: went });
        hold.release();
        expect((await taken).status).toBe(200);
        expect(await went).toMatchObject(door.refused);
      } finally {
        hold.restore();
      }
      expect(await liveIn(t)).toBe(0);
    });
  });

  describe('who uses a variable', () => {
    it('is each live version whose step reads it, and none that only has the word, or that no environment runs', async () => {
      const t = await team();
      await channel(t, { production: '#sales', staging: '#test' });
      const word = ir(
        [
          { ...irNode('trigger', 'orchestr:webhook', {}), metadata: { trigger: true } },
          irNode('channel', 'text.concat', { texts: ['the channel'], separator: '' }),
          irNode('look', 'orchestr:code', { language: 'js', code: 'return "{{$vars.channel}}";' }),
        ],
        [irEdge('trigger', 'channel'), irEdge('channel', 'look')],
      );
      await deploy(t, { ...word, name: 'the word' });
      const draft = { workflow_json: { ...says('orchestr:webhook'), name: 'a draft' }, live: false };
      await post(t, '/api/deploy', draft).expect(201);
      await setValue(t, { values: { [t.env.production!]: null } }).expect(200);
      await setValue(t, { values: { [t.env.production!]: '#sales' } }).expect(200);

      const names = ['Alerts', 'Billing', 'Chats', 'Digest', 'Errands'];
      const made: string[] = [];
      for (const name of names) made.push(await deploy(t, { ...says('orchestr:webhook'), name }));
      await promote(t, made[1]!, 'staging');
      // As before environments had rows: what runs is known by the workflow alone, or by the environment's name.
      await db.query(`DELETE FROM workflow_env_pointers WHERE workflow_id = $1`, [made[0]]);
      await db.query(`UPDATE workflow_env_pointers SET environment_id = NULL WHERE workflow_id = $1`, [
        made[1],
      ]);
      const refused = await as(owner.session, t.org, http().delete('/api/variables/channel')).expect(409);
      expect(refused.body.detail).toBe(
        'The variable "channel" is in use: "Alerts" in production, "Billing" in production, "Billing" in staging and 3 more. First make a version live there that doesn\'t use it',
      );
      const used = refused.body.used_by as Array<{ workflow_name: string }>;
      expect(used.map((by) => by.workflow_name)).toEqual(['Alerts', 'Billing', ...names.slice(1)]);
    });

    it('may also be a live Code step that mentions $vars: each is named with where it runs, to every member', async () => {
      const t = await team();
      const other = await team();
      await channel(t, { production: '#sales', staging: '#test' });
      const reads = (name: string) => ({
        ...ir(
          [
            { ...irNode('trigger', 'orchestr:webhook', {}), metadata: { trigger: true } },
            { ...irNode('sum', 'orchestr:code', { code: 'return $vars.channel;' }), name: 'Sum' },
            irNode('plain', 'orchestr:code', { code: 'return "vars";' }),
          ],
          [irEdge('trigger', 'sum'), irEdge('sum', 'plain')],
        ),
        name,
      });
      const wf = await deploy(t, reads('Order intake'));
      await promote(t, wf, 'staging');
      await deploy(t, says('orchestr:webhook'));
      await post(t, '/api/deploy', { workflow_json: reads('a draft'), live: false }).expect(201);
      await deploy(other, reads('elsewhere'));

      const step = { workflow_id: wf, workflow_name: 'Order intake', node_id: 'sum', node_name: 'Sum' };
      const { body } = await get(t, '/api/variables/code-steps', member.session).expect(200);
      expect(body).toEqual({
        code_steps: [
          { ...step, environment_id: t.env.production, environment: 'production' },
          { ...step, environment_id: t.env.staging, environment: 'staging' },
        ],
      });
    });
  });

  it('shows the values a run was given to members of its workspace, and to nobody removed from it', async () => {
    const t = await team();
    await channel(t, { production: '#sales' });
    const wf = await deploy(t, says('orchestr:webhook'));
    await http().post(`/api/hooks/${wf}/production`).send({}).expect(202);
    const [run] = await ended(wf);
    const path = `/api/runs/${encodeURIComponent(run!.id)}`;
    const seen = await get(t, path, member.session).expect(200);
    expect(seen.body.variables).toEqual({ channel: '#sales' });
    expect(Object.keys(seen.body.outputs as object).sort()).toEqual(['say', 'trigger']);

    // As an earlier release saves a run it ends.
    await db.query(
      `UPDATE runtime_runs SET outputs = (outputs::jsonb || '{"vars$":{"channel":"#sales"}}')::json WHERE id = $1`,
      [run!.id],
    );
    const again = await get(t, path, member.session).expect(200);
    expect(again.body.outputs).toEqual(seen.body.outputs);
    const { body } = await get(t, `/api/runs/samples?workflow_id=${wf}`).expect(200);
    expect(Object.keys(body.sample.outputs as object).sort()).toEqual(['say', 'trigger']);

    await as(owner.session, t.org, http().delete(`/api/orgs/${t.org}/members/${member.id}`)).expect((r) =>
      expect(r.status).toBeLessThan(300),
    );
    const after = await get(
      { ...t, org: member.personalOrg },
      `/api/runs/${encodeURIComponent(run!.id)}`,
      member.session,
    );
    expect(after.body).toMatchObject({ status: 'not_found', variables: null });
    expect(JSON.stringify(after.body)).not.toContain('#sales');
  });

  it('keeps them out of what a run saves when an error lane ends it, too', async () => {
    const t = await team();
    await channel(t, { byDefault: '#test', production: '#sales' });
    const doc = ir(
      [
        irNode('trigger', 'orchestr:webhook', {}),
        irNode('boom', 'orchestr:code', { language: 'js', code: 'throw new Error("boom");' }),
        irNode('say', 'text.concat', SAYS),
        irNode('look', 'orchestr:code', { language: 'js', code: 'return Object.keys(steps);' }),
      ],
      [irEdge('trigger', 'boom'), irEdge('boom', 'say', 'error'), irEdge('say', 'look')],
    );
    const wf = await deploy(t, doc);
    await http().post(`/api/hooks/${wf}/production`).send({}).expect(202);
    const [run] = await ended(wf);
    expect(run).toMatchObject({ status: 'completed', vars: { channel: '#sales' } });
    expect(JSON.stringify(run!.outputs)).not.toContain('vars$');
    expect(run!.outputs).toMatchObject({ say: 'to #sales' });

    const ran = await post(t, '/api/runs/from-ir', { workflow_ir: doc }).expect(201);
    expect(ran.body.outputs).toMatchObject({ say: 'to #test' });
    expect(JSON.stringify(ran.body)).not.toContain('vars$');
  });

  it("never reads Default's for an environment it has no id of", async () => {
    const t = await team();
    await channel(t, { byDefault: '#test', production: '#sales' });
    const at = { orgId: t.org, environment: 'production', environmentId: null };
    expect([...(await valuesAt(app.get(DataSource).manager, at))]).toEqual([['channel', null]]);
  });
});

/** The real service in its own process, so a restart is one. */
describe('a run in progress (e2e, child process, DBOS on, mock auth)', () => {
  let db: Client;
  let databaseUrl: string;
  let service: ServiceProcess | undefined;
  const READS = 'return { all: { ...$vars } };';

  const send = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(`${service!.base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new Error(`${method} ${path} ${res.status} ${JSON.stringify(answer)}`);
    return answer;
  };
  const run = async (runId: string, status: string): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 300; i++) {
      const now = await send('GET', `/api/runs/${runId}`).catch(() => ({ status: 'unreachable' }));
      if (now.status === status) return now;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`${runId} never was ${status}\n${service?.log().slice(-4_000) ?? ''}`);
  };

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
  }, 90_000);

  afterAll(async () => {
    await service?.crash();
    await db.end();
  }, 30_000);

  it('keeps its values through a change of them and a restart, while the next run gets the new ones', async () => {
    const doc = ir(
      [
        irNode('trigger', 'orchestr:webhook', {}),
        irNode('early', 'orchestr:code', { code: READS }),
        irNode('approve', 'orchestr:wait_for_event', { topic: 'ok', timeout_minutes: 10 }),
        irNode('say', 'text.concat', SAYS),
        irNode('late', 'orchestr:code', { code: READS }),
      ],
      [
        irEdge('trigger', 'early'),
        irEdge('early', 'approve'),
        irEdge('approve', 'say'),
        irEdge('say', 'late'),
      ],
    );
    await send('POST', '/api/variables', { name: 'channel', type: 'text', default_value: '#before' });
    await send('POST', '/api/runs/async', { workflow_ir: doc, run_id: 'first' });
    await run('first', 'waiting');
    await send('PATCH', '/api/variables/channel', { default_value: '#after' });
    await send('POST', '/api/runs/async', { workflow_ir: doc, run_id: 'second' });
    await run('second', 'waiting');

    await service!.crash();
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
    for (const [id, channel] of [
      ['first', '#before'],
      ['second', '#after'],
    ] as const) {
      await send('POST', `/api/runs/${id}/events`, { topic: 'ok', payload: {} });
      const done = await run(id, 'completed');
      expect(done.variables).toEqual({ channel });
      const read = { all: { channel } };
      expect(done.outputs).toMatchObject({ early: read, say: `to ${channel}`, late: read });
      expect(done.outputs).not.toHaveProperty(['vars$']);
    }
  }, 120_000);

  it('gives a Code step a crash cut off the values its run had, though they were changed before it runs again', async () => {
    const busy = `const until = Date.now() + 3_000; while (Date.now() < until); ${READS}`;
    const doc = ir(
      [irNode('trigger', 'orchestr:webhook', {}), irNode('code', 'orchestr:code', { code: busy })],
      [irEdge('trigger', 'code')],
    );
    await send('PATCH', '/api/variables/channel', { default_value: '#cut' });
    await send('POST', '/api/runs/async', { workflow_ir: doc, run_id: 'code-cut-off' });
    const statusOfCode = async (): Promise<string | undefined> =>
      (
        await db.query<{ status: string }>(
          `SELECT s.status FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id
           WHERE r.run_id LIKE '%code-cut-off' AND s.step_key = 'code'`,
        )
      ).rows[0]?.status;
    for (let i = 0; i < 300 && (await statusOfCode()) !== 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await send('PATCH', '/api/variables/channel', { default_value: '#later' });
    expect(await statusOfCode()).toBe('running');
    await service!.crash();
    expect(await statusOfCode()).toBe('running');

    service = await bootService({ service: THIS_SERVICE, databaseUrl });
    const done = await run('code-cut-off', 'completed');
    expect(done.variables).toEqual({ channel: '#cut' });
    expect(done.outputs).toMatchObject({ code: { all: { channel: '#cut' } } });
  }, 120_000);

  it('gives a called run whose step is run again after a crash the values it had, and the next one the new', async () => {
    const leaf = {
      ...ir(
        [
          { ...irNode('trigger', 'orchestr:tool_trigger', TOOL), metadata: { trigger: true } },
          irNode('nap', 'orchestr:wait_for_duration', { amount: 4 / 60, unit: 'minutes' }),
          irNode('say', 'text.concat', { texts: ['to ', '{{$vars.where}}'], separator: '' }),
        ],
        [irEdge('trigger', 'nap'), irEdge('nap', 'say')],
      ),
      name: 'naps',
    };
    const { environments } = (await send('GET', '/api/environments')) as {
      environments: Array<{ id: string; name: string }>;
    };
    const production = environments.find(({ name }) => name === 'production')!.id;
    await send('POST', '/api/variables', {
      name: 'where',
      type: 'text',
      default_value: '#before',
      values: { [production]: '#live' },
    });
    const { workflow_id } = await send('POST', '/api/deploy', { workflow_json: leaf });
    const caller = ir(
      [
        irNode('trigger', 'orchestr:webhook', {}),
        irNode('call', 'orchestr:call_workflow', { workflow_id, input: {} }),
      ],
      [irEdge('trigger', 'call')],
    );
    const napping = async (): Promise<boolean> =>
      (
        await db.query(
          `SELECT 1 FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id WHERE r.workflow_id = $1`,
          [workflow_id],
        )
      ).rows.length > 0;
    await send('POST', '/api/runs/async', { workflow_ir: caller, run_id: 'cut-off' });
    for (let i = 0; i < 100 && !(await napping()); i++) await new Promise((r) => setTimeout(r, 50));
    expect(await napping()).toBe(true);
    await service!.crash();
    await db.query(`UPDATE workspace_vars SET default_value = '"#after"' WHERE name = 'where'`);
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
    expect((await run('cut-off', 'completed')).outputs).toMatchObject({ call: 'to #before' });

    await send('POST', '/api/runs/async', { workflow_ir: caller, run_id: 'next' });
    expect((await run('next', 'completed')).outputs).toMatchObject({ call: 'to #after' });
    const { rows } = await db.query<{ vars: unknown }>(
      `SELECT vars FROM runtime_runs WHERE workflow_id = $1 ORDER BY started_at`,
      [workflow_id],
    );
    expect(rows.map((row) => row.vars)).toEqual([{ where: '#before' }, { where: '#after' }]);
  }, 120_000);

  it('gives a called run the value one further down got before it was taken away and a restart', async () => {
    const callable = (name: string, step: ReturnType<typeof irNode>) => ({
      ...ir(
        [{ ...irNode('trigger', 'orchestr:tool_trigger', TOOL), metadata: { trigger: true } }, step],
        [irEdge('trigger', step.id)],
      ),
      name,
    });
    const deploy = async (doc: object): Promise<unknown> =>
      (await send('POST', '/api/deploy', { workflow_json: doc })).workflow_id;
    const calls = (id: string, workflow_id: unknown) =>
      irNode(id, 'orchestr:call_workflow', { workflow_id, input: {} });
    const { environments } = (await send('GET', '/api/environments')) as {
      environments: Array<{ id: string; name: string }>;
    };
    const production = environments.find(({ name }) => name === 'production')!.id;
    await send('POST', '/api/variables', {
      name: 'deep',
      type: 'text',
      default_value: 'one',
      values: { [production]: 'live' },
    });
    const leaf = await deploy(
      callable('deep leaf', irNode('say', 'text.concat', { texts: ['{{$vars.deep}}'], separator: '' })),
    );
    const between = await deploy(callable('deep between', calls('call', leaf)));
    const caller = ir(
      [
        irNode('trigger', 'orchestr:webhook', {}),
        calls('first', between),
        irNode('approve', 'orchestr:wait_for_event', { topic: 'ok', timeout_minutes: 10 }),
        calls('second', leaf),
      ],
      [irEdge('trigger', 'first'), irEdge('first', 'approve'), irEdge('approve', 'second')],
    );
    await send('POST', '/api/runs/async', { workflow_ir: caller, run_id: 'deep' });
    await run('deep', 'waiting');
    await send('PATCH', '/api/variables/deep', { default_value: null });
    await service!.crash();
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
    await send('POST', '/api/runs/deep/events', { topic: 'ok', payload: {} });
    const done = await run('deep', 'completed');
    expect(done.outputs).toMatchObject({ first: 'one', second: 'one' });
    expect(done.variables).toBeNull();
  }, 120_000);

  it('gives a called run cut off after a publish what the new version reads too, and lists it on its run', async () => {
    const naps = (names: string[]) => ({
      ...ir(
        [
          { ...irNode('trigger', 'orchestr:tool_trigger', TOOL), metadata: { trigger: true } },
          irNode('nap', 'orchestr:wait_for_duration', { amount: 4 / 60, unit: 'minutes' }),
          irNode('say', 'text.concat', { texts: names.map((name) => `{{$vars.${name}}}`), separator: ' ' }),
        ],
        [irEdge('trigger', 'nap'), irEdge('nap', 'say')],
      ),
      name: 'naps twice',
    });
    const { environments } = (await send('GET', '/api/environments')) as {
      environments: Array<{ id: string; name: string }>;
    };
    const production = environments.find(({ name }) => name === 'production')!.id;
    for (const name of ['own', 'extra']) {
      const values = { [production]: 'live' };
      await send('POST', '/api/variables', { name, type: 'text', default_value: `${name} 1`, values });
    }
    const { workflow_id } = await send('POST', '/api/deploy', { workflow_json: naps(['own']) });
    const caller = ir(
      [
        irNode('trigger', 'orchestr:webhook', {}),
        irNode('call', 'orchestr:call_workflow', { workflow_id, input: {} }),
      ],
      [irEdge('trigger', 'call')],
    );
    const listed = async (): Promise<unknown> =>
      (
        await db.query<{ vars: unknown }>(`SELECT vars FROM runtime_runs WHERE workflow_id = $1`, [
          workflow_id,
        ])
      ).rows[0]?.vars;
    const lists = async (vars: object): Promise<void> => {
      for (let i = 0; i < 60 && !isDeepStrictEqual(await listed(), vars); i++)
        await new Promise((r) => setTimeout(r, 50));
      expect(await listed()).toEqual(vars);
    };
    const cutOffAndChange = async (name: string): Promise<void> => {
      await service!.crash();
      await db.query(`UPDATE workspace_vars SET default_value = $2 WHERE name = $1`, [name, `"${name} 2"`]);
      service = await bootService({ service: THIS_SERVICE, databaseUrl });
    };
    await send('POST', '/api/runs/async', { workflow_ir: caller, run_id: 'published' });
    await lists({ own: 'own 1' });
    const path = `/api/workflows/${workflow_id as string}`;
    await send('POST', `${path}/commit`, { workflow_json: naps(['own', 'extra']) });
    await send('POST', `${path}/publish`, {});
    await cutOffAndChange('own');
    await lists({ own: 'own 1', extra: 'extra 1' });
    await cutOffAndChange('extra');
    expect((await run('published', 'completed')).outputs).toMatchObject({ call: 'own 1 extra 1' });
    expect(await listed()).toEqual({ own: 'own 1', extra: 'extra 1' });
  }, 120_000);
});

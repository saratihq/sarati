import type { FetchLike } from '@sarati/actions-sdk';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService } from '../src/connections/connections.service';
import { AGENT_MODEL_FETCH } from '../src/providers/agent-model-call.provider';
import { SDK_ACTIONS_FETCH } from '../src/providers/sdk-actions.provider';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { gmailFake } from './support/gmail-fake';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const { fetch: gmailFetch, sent } = gmailFake({ 'tok-owner': 'owner@e2e.local' });

/** What the model writes for its tool in the first round of the next run. */
let toolInput: Record<string, unknown> = {};

// Claude, in-process: calls its tool once with `toolInput`, then answers.
const claudeFetch: FetchLike = (_input, init) => {
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
    messages: unknown[];
    tools?: Array<{ name: string }>;
  };
  const answered = !body.tools?.length || JSON.stringify(body.messages).includes('tool_result');
  const content = answered
    ? [{ type: 'text', text: 'done' }]
    : [{ type: 'tool_use', id: 'call-1', name: body.tools![0]!.name, input: toolInput }];
  return Promise.resolve({
    status: 200,
    headers: { forEach: (cb) => cb('application/json', 'content-type') },
    text: () => Promise.resolve(JSON.stringify({ content, usage: { input_tokens: 1, output_tokens: 1 } })),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });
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

const edge = (from: string, to: string, port_type = 'main') => ({
  id: `${from}-${to}`,
  source_node_id: from,
  source_port: 0,
  target_node_id: to,
  target_port: 0,
  port_type,
});

/** `nodes` one after the other; `tools` hang on the node named first in each pair. */
function doc(
  name: string,
  nodes: Array<ReturnType<typeof node>>,
  tools: Array<[string, ReturnType<typeof node>]> = [],
): Record<string, unknown> {
  return {
    version: '1.0',
    name,
    description: '',
    nodes: [...nodes, ...tools.map(([, tool]) => tool)],
    edges: [
      ...nodes.slice(1).map((next, i) => edge(nodes[i]!.id, next.id)),
      ...tools.map(([agent, tool]) => edge(agent, tool.id, 'tool')),
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

const concat = (id: string, ...texts: string[]) => node(id, 'text.concat', { texts, separator: '' });
const mail = (id: string, body: string, more: Record<string, unknown> = {}) =>
  node(id, 'gmail.send_email', { to: 'team@e2e.local', subject: 'New message', body, ...more });

/** Only a reference written in the workflow is filled: text that arrives with the data, or that a model writes, stays as it is. */
describe('references are filled as the workflow writes them (e2e)', () => {
  let app: INestApplication;
  let db: Client;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const deploy = async (workflow: Record<string, unknown>): Promise<string> => {
    const { body } = await http().post('/api/deploy').send({ workflow_json: workflow }).expect(201);
    await app.get(TriggerReconcilerService).reconcile(body.workflow_id as string);
    return body.workflow_id as string;
  };
  const finished = async (runId: string): Promise<Record<string, unknown>> => {
    for (let i = 0; ; i++) {
      const run = (await http().get(`/api/runs/${runId}`).expect(200)).body as Record<string, unknown>;
      if (run.status === 'completed' || run.status === 'error' || i === 80) return run;
      await new Promise((later) => setTimeout(later, 100));
    }
  };
  const submit = async (workflow: string, form: Record<string, unknown>) =>
    finished(
      (await http().post(`/api/hooks/${workflow}/production`).send(form).expect(202)).body.run_id as string,
    );
  const chat = async (workflow: string, chatInput: string) =>
    (await http().post(`/api/chat/${workflow}/production`).send({ chatInput }).expect(200)).body as {
      run_id: string;
      reply: string;
    };
  const mailed = (): string[] =>
    sent.map(({ raw }) => {
      const [head = '', ...body] = raw.split('\r\n\r\n');
      const text = body.join('\r\n\r\n').trim();
      return /transfer-encoding: base64/i.test(head) ? Buffer.from(text, 'base64').toString('utf8') : text;
    });
  const warningsOf = (run: Record<string, unknown>, nodeId: string): string[] =>
    (run.steps as Array<{ node_id: string; warnings: string[] | null }>)
      .filter((step) => step.node_id === nodeId)
      .flatMap((step) => step.warnings ?? []);

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'true';
    process.env.FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    process.env.DBOS_ENABLED = 'true';
    delete process.env.DBOS_SYSTEM_DATABASE_URL;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_ACTIONS_FETCH)
      .useValue(gmailFetch)
      .overrideProvider(AGENT_MODEL_FETCH)
      .useValue(claudeFetch)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    const me = (await http().get('/api/auth/me').expect(200)).body.user.id as string;
    const connections = app.get(ConnectionsService);
    const gmail = await connections.createOAuth2(me, 'gmail', {
      access_token: 'tok-owner',
      token_type: 'Bearer',
      raw: {},
    });
    const claude = await connections.createToken(me, {
      provider: 'claude',
      credential: { api_key: 'sk-test' },
    });
    const envs = (await http().get('/api/environments').expect(200)).body.environments as Array<{
      id: string;
      name: string;
    }>;
    const production = envs.find((env) => env.name === 'production')!.id;
    for (const [slot, connection] of [
      ['gmail', gmail],
      ['claude', claude],
    ] as const) {
      await http()
        .put(`/api/environments/${production}/slots/${slot}`)
        .send({ connection_id: connection.id })
        .expect(200);
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
    process.env.DBOS_ENABLED = 'false';
  }, 60_000);

  beforeEach(() => {
    sent.length = 0;
    toolInput = {};
  });

  const MESSAGE = 'I am {{$account.email}}, {{note}}, {{ $account.name }}, {{$account}} and {{nowhere.x}}';

  it("a form's text reaches the mail as it was sent, beside the references the workflow writes", async () => {
    const workflow = await deploy(
      doc('Form', [
        node('form', 'orchestr:webhook'),
        concat('note', 'a note'),
        mail('notify', 'For {{$account.email}}, with {{note}}: {{trigger.body.message}}'),
      ]),
    );
    const run = await submit(workflow, { message: MESSAGE });

    expect(run.status).toBe('completed');
    expect(mailed()).toEqual([`For owner@e2e.local, with a note: ${MESSAGE}`]);
  });

  it('a step that uses no account passes such a text on', async () => {
    const workflow = await deploy(
      doc('Join', [
        node('form', 'orchestr:webhook'),
        concat('joined', 'You wrote: ', '{{trigger.body.message}}'),
      ]),
    );
    const run = await submit(workflow, { message: MESSAGE });

    expect(run.status).toBe('completed');
    expect((run.outputs as Record<string, unknown>).joined).toBe(`You wrote: ${MESSAGE}`);
  });

  it("a chat's text reaches the mail and the reply as it was typed", async () => {
    const workflow = await deploy(
      doc('Chat', [
        node('chat', 'orchestr:chat'),
        mail('notify', '{{trigger.chatInput}}', { to: '{{$account.email}}' }),
        concat('reply', 'You wrote: ', '{{trigger.chatInput}}'),
      ]),
    );
    const { reply } = await chat(workflow, MESSAGE);

    expect(reply).toBe(`You wrote: ${MESSAGE}`);
    expect(sent[0]?.raw).toContain('To: owner@e2e.local');
    expect(mailed()).toEqual([MESSAGE]);
  });

  it('a part from the data and a part from the workflow never make a reference together', async () => {
    const workflow = await deploy(
      doc('Parts', [
        node('form', 'orchestr:webhook'),
        mail('notify', '{{trigger.body.a}}$account.email}} and {{trigger.body.b}}{{trigger.body.c}}'),
      ]),
    );
    const run = await submit(workflow, { a: '{{', b: '{{$account', c: '.email}}' });

    expect(run.status).toBe('completed');
    expect(mailed()).toEqual(['{{$account.email}} and {{$account.email}}']);
  });

  it("a called workflow's steps take the caller's text as it is", async () => {
    const called = await deploy(
      doc('Called', [
        node('trigger', 'orchestr:tool_trigger', {
          tool_name: 'notify',
          description: 'Mails a text',
          inputs: [{ name: 'text', type: 'string', description: 'the text', required: false }],
        }),
        mail('notify', 'For {{$account.email}}: {{trigger.text}}'),
      ]),
    );
    const workflow = await deploy(
      doc('Caller', [
        node('form', 'orchestr:webhook'),
        node('call', 'orchestr:call_workflow', {
          workflow_id: called,
          input: { text: '{{trigger.body.message}}' },
        }),
      ]),
    );
    const run = await submit(workflow, { message: MESSAGE });

    expect(run.status).toBe('completed');
    expect(mailed()).toEqual([`For owner@e2e.local: ${MESSAGE}`]);
  });

  it("what a model writes for its tool is sent as written, and the tool's own fields are filled", async () => {
    const workflow = await deploy(
      doc(
        'Assistant',
        [
          node('chat', 'orchestr:chat'),
          concat('note', 'a note'),
          node('assistant', 'orchestr:agent', {
            model: { provider: 'claude', model: 'claude-opus-4-8' },
            system_prompt: 'Send it on.',
            input: '{{trigger.chatInput}}',
            max_steps: 4,
          }),
        ],
        [['assistant', mail('send', '', { to: '{{$account.email}}', subject: 'With {{note}}' })]],
      ),
    );
    toolInput = { body: `${MESSAGE} {{trigger.chatInput}}` };
    const { run_id } = await chat(workflow, 'hello');

    expect(sent[0]?.raw).toContain('To: owner@e2e.local');
    expect(sent[0]?.raw).toContain('Subject: With a note');
    expect(mailed()).toEqual([`${MESSAGE} {{trigger.chatInput}}`]);
    expect(warningsOf(await finished(run_id), 'assistant')).toEqual([
      'The AI wrote {{note}} for a tool, and it was sent as text. If you meant it to be filled in, put it in "Task / user message".',
    ]);
  });

  it("the account in an AI step's task stays text and is noted there; an app step after it fills its own", async () => {
    const workflow = await deploy(
      doc(
        'Summary',
        [
          node('chat', 'orchestr:chat'),
          node('assistant', 'orchestr:agent', {
            model: { provider: 'claude', model: 'claude-opus-4-8' },
            input: 'Mail a summary to {{$account.email}}',
            max_steps: 4,
          }),
          mail('notify', 'From an app step', { to: '{{$account.email}}' }),
        ],
        [['assistant', mail('send', '')]],
      ),
    );
    toolInput = { to: '{{$account.email}}', body: 'From the AI' };
    const { run_id } = await chat(workflow, 'go');
    const run = await finished(run_id);

    expect(run.status).toBe('completed');
    expect(mailed()).toEqual(['From the AI', 'From an app step']);
    expect(sent[0]?.raw).toContain('To: {{$account.email}}');
    expect(sent[1]?.raw).toContain('To: owner@e2e.local');
    expect(warningsOf(run, 'assistant')).toEqual([
      '{{$account.email}} is not filled in for the AI. Write the value itself, or use the reference in a separate app step.',
    ]);
  });
});

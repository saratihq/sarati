import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from 'pg';
import request from 'supertest';

import { AGENT_MODEL_CALL } from '../src/runtime/agent';
import { ir, irNode } from './support/golden-docs';
import { bootLimitsApp, chain, edgeOn, type LimitsApp, MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const CAP = 65_536;
const TOO_LARGE =
  'Step returned too much data: more than 64 KB, the most one step may return (STEP_OUTPUT_MAX_BYTES).';
const BIG = 100_000;
const scoped = (runId: string): string => `${MOCK_USER_ID}:${runId}`;
const say = (id: string) => irNode(id, 'text.concat', { texts: [id], separator: '' });
const code = (id: string, body: string, parameters: Record<string, unknown> = {}) =>
  irNode(id, 'orchestr:code', { language: 'js', code: body, ...parameters });
const bigCode = (id: string, parameters: Record<string, unknown> = {}) =>
  code(id, `return 'x'.repeat(${BIG});`, parameters);

const LOOP_TOO_LARGE =
  'The called workflow ended in a loop whose list is too large to pass on, so this step has no result. Add a step after the loop that returns what you need.';
/** A workflow others call, ending in three rounds of a request answered with half the cap. */
const halfLoop = (base: string) => ({
  ...ir(
    [
      irNode('trigger', 'orchestr:tool_trigger', {
        tool_name: 'half_loop',
        description: 'half loop',
        inputs: [],
      }),
      irNode('loop', 'orchestr:loop', {
        mode: 'while',
        condition: { left: '{{loopRound}}', op: 'lt', right: 2 },
        max_iterations: 5,
      }),
      fetchStep(base, 'half', '/half'),
    ],
    chain(['trigger', 'loop', 'half']),
  ),
  name: 'half loop',
});

/** A loopback fixture answering `/big` with about 100 KB of JSON and anything else small, counting each path's requests. */
class BigFixture {
  private readonly hits = new Map<string, number>();
  private readonly server = createServer((req, res) => {
    const path = req.url ?? '/';
    this.hits.set(path, this.count(path) + 1);
    res.writeHead(200, { 'content-type': 'application/json' });
    const body = { '/big': { data: 'x'.repeat(BIG) }, '/half': { data: 'h'.repeat(CAP / 2) } }[path];
    res.end(JSON.stringify(body ?? { ok: true }));
  });

  get base(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  count(path: string): number {
    return this.hits.get(path) ?? 0;
  }
}

const fetchStep = (base: string, id: string, path = '/big') =>
  irNode(id, 'http.send_request', { method: 'GET', url: `${base}${path}` });

/** The step output cap (constitution row 28) on the real engine, DBOS on, STEP_OUTPUT_MAX_BYTES=65536. */
describe('step output cap (e2e, DBOS on)', () => {
  const fixture = new BigFixture();
  // Calls its first tool once, then answers.
  const model = {
    answer: 'done',
    calls: [] as Array<{ messages: Array<{ role: string; content: string }> }>,
    call(req: { tools: Array<{ name: string }>; messages: Array<{ role: string; content: string }> }) {
      this.calls.push({ messages: structuredClone(req.messages) });
      return Promise.resolve(
        this.calls.length === 1
          ? {
              text: 'looking',
              toolCalls: [{ id: `c${randomBytes(4).toString('hex')}`, name: req.tools[0]!.name, input: {} }],
            }
          : { text: this.answer, toolCalls: [] },
      );
    },
  };
  let limits: LimitsApp;
  let dbos: Client;
  const http = () => request(limits.app.getHttpServer());
  const run = (runId: string, nodes: unknown[], edges: unknown[]) =>
    http()
      .post('/api/runs/from-ir')
      .send({ run_id: runId, workflow_ir: ir(nodes, edges) });
  const stepOf = async (runId: string, nodeId: string) =>
    (
      await limits.db.query<{ status: string; error: string | null }>(
        `SELECT status, error FROM runtime_run_steps WHERE run_id = $1 AND node_id = $2`,
        [scoped(runId), nodeId],
      )
    ).rows[0];
  const recordedOp = async (runId: string, nodeId: string) =>
    (
      await dbos.query<{ no_output: boolean; error_length: number }>(
        `SELECT output IS NULL AS no_output, length(error) AS error_length FROM dbos.operation_outputs
          WHERE workflow_uuid = $1 AND function_name LIKE $2`,
        [scoped(runId), `step|%:${nodeId}`],
      )
    ).rows;

  beforeAll(async () => {
    await fixture.listen();
    limits = await bootLimitsApp({ STEP_OUTPUT_MAX_BYTES: String(CAP) }, (builder) =>
      builder.overrideProvider(AGENT_MODEL_CALL).useValue(model),
    );
    const system = new URL(limits.url);
    system.pathname = `${system.pathname}_dbos`;
    dbos = new Client({ connectionString: system.toString() });
    await dbos.connect();
  }, 60_000);

  beforeEach(() => {
    model.calls = [];
    model.answer = 'done';
  });

  afterAll(async () => {
    await dbos.end();
    await limits.close();
    await fixture.close();
  }, 60_000);

  it('a step returning more than STEP_OUTPUT_MAX_BYTES fails with the step output limit, and DBOS records the refusal, not the payload', async () => {
    const res = await run('cap-refused', [bigCode('big'), say('after')], chain(['big', 'after']));

    expect(res.status).toBe(422);
    expect(res.body.detail).toContain(TOO_LARGE);
    expect(await stepOf('cap-refused', 'big')).toMatchObject({
      status: 'error',
      error: expect.stringContaining(TOO_LARGE),
    });
    expect(await stepOf('cap-refused', 'after')).toBeUndefined();
    const [op] = await recordedOp('cap-refused', 'big');
    expect(op?.no_output).toBe(true);
    // The refusal with its stack, not the 100 KB it refused.
    expect(op?.error_length).toBeLessThan(8_000);
  }, 60_000);

  it("a real run's trace names its steps and their warnings without their outputs, which DBOS records once in its result; a dry run's keeps them", async () => {
    const nodes = [
      code('words', "return { text: 'said-by-words' };"),
      irNode('unread', 'text.concat', { texts: ['{{words.missing}}'], separator: '' }),
      code('fails', "throw new Error('said-by-fails');", { onError: 'continue' }),
    ];
    const edges = chain(['words', 'unread', 'fails']);
    const real = await run('trace-real', nodes, edges).expect(201);
    const warnings = [expect.stringContaining('{{words.missing}}')];
    expect(real.body.trace).toEqual([
      { nodeId: 'words', node: 'words' },
      { nodeId: 'unread', node: 'unread', warnings },
      { nodeId: 'fails', node: 'fails' },
    ]);
    expect(real.body.outputs).toMatchObject({
      words: { text: 'said-by-words' },
      fails: { error: { message: expect.stringContaining('said-by-fails') } },
    });
    const recorded = await dbos.query<{ output: string }>(
      `SELECT output FROM dbos.workflow_status WHERE workflow_uuid = $1`,
      [scoped('trace-real')],
    );
    for (const said of ['said-by-words', 'said-by-fails']) {
      expect(recorded.rows[0]!.output.split(said)).toHaveLength(2);
    }

    const dry = await http()
      .post('/api/runs/from-ir')
      .send({ run_id: 'trace-dry', workflow_ir: ir(nodes, edges), dry_run: true })
      .expect(201);
    expect(
      (dry.body.trace as Array<{ node: string; output: unknown }>).map((t) => [t.node, t.output]),
    ).toEqual(['words', 'unread', 'fails'].map((id) => [id, dry.body.outputs[id]]));
  }, 60_000);

  it('an error lane catches an oversized output and the run completes; continue-on-fail carries on', async () => {
    const laned = await run(
      'cap-laned',
      [bigCode('big'), say('handler'), say('after')],
      [edgeOn('big', 'handler', 0, 'error'), edgeOn('big', 'after')],
    );
    expect(laned.status).toBe(201);
    expect(await stepOf('cap-laned', 'handler')).toMatchObject({ status: 'completed' });
    expect(await stepOf('cap-laned', 'after')).toBeUndefined();

    const continued = await run(
      'cap-continued',
      [
        bigCode('big', { onError: 'continue' }),
        irNode('after', 'text.concat', { texts: ['{{big.error.message}}'], separator: '' }),
      ],
      chain(['big', 'after']),
    );
    expect(continued.status).toBe(201);
    expect(await stepOf('cap-continued', 'after')).toMatchObject({ status: 'completed' });
    expect(JSON.stringify(continued.body.outputs.after)).toContain(TOO_LARGE);
  }, 60_000);

  it("an AI Agent's oversized tool output is fed back to the model as an error and the agent goes on", async () => {
    const res = await run(
      'cap-agent',
      [
        irNode('agent', 'orchestr:agent', {
          model: { provider: 'claude', model: 'claude-opus-4-8' },
          system_prompt: 'Look it up.',
          max_steps: 5,
          input: 'go',
        }),
        fetchStep(fixture.base, 'lookup'),
      ],
      [edgeOn('agent', 'lookup', 0, 'tool')],
    );

    expect(res.status).toBe(201);
    expect(model.calls).toHaveLength(2);
    const fed = model.calls[1]!.messages.find((m) => m.role === 'tool');
    expect(fed?.content).toContain(TOO_LARGE);
    expect(res.body.outputs.agent).toMatchObject({ text: 'done' });
  }, 60_000);

  it('a sub-workflow whose terminal output is over the cap fails the calling step', async () => {
    // Its terminal output is an AI Agent's result, holding a tool output and an answer each under the cap and together over it.
    model.answer = 'a'.repeat(CAP / 2);
    const deployed = await http()
      .post('/api/deploy')
      .send({
        workflow_json: {
          ...ir(
            [
              irNode('trigger', 'orchestr:tool_trigger', {
                tool_name: 'two_halves',
                description: 'two halves',
                inputs: [],
              }),
              irNode('agent', 'orchestr:agent', {
                model: { provider: 'claude', model: 'claude-opus-4-8' },
                system_prompt: 'Look it up.',
                max_steps: 5,
                input: 'go',
              }),
              fetchStep(fixture.base, 'lookup', '/half'),
            ],
            [edgeOn('trigger', 'agent'), edgeOn('agent', 'lookup', 0, 'tool')],
          ),
          name: 'two halves',
        },
      })
      .expect(201);

    const res = await run(
      'cap-called',
      [irNode('call', 'orchestr:call_workflow', { workflow_id: deployed.body.workflow_id })],
      [],
    );

    expect(res.status).toBe(422);
    expect(fixture.count('/half')).toBe(1);
    expect(await stepOf('cap-called', 'call')).toMatchObject({
      status: 'error',
      error: expect.stringContaining(TOO_LARGE),
    });
    const called = await limits.db.query<{ status: string }>(
      `SELECT status FROM runtime_runs WHERE parent_run_id = $1`,
      [scoped('cap-called')],
    );
    expect(called.rows).toEqual([{ status: 'completed' }]);
  }, 60_000);

  it('a called workflow that ends in a loop over the cap leaves its caller without a result and a warning, and the run goes on', async () => {
    const deployed = await http()
      .post('/api/deploy')
      .send({ workflow_json: halfLoop(fixture.base) })
      .expect(201);
    const before = fixture.count('/half');
    const res = await run(
      'cap-loop',
      [irNode('call', 'orchestr:call_workflow', { workflow_id: deployed.body.workflow_id }), say('after')],
      chain(['call', 'after']),
    );

    expect(res.status).toBe(201);
    expect(fixture.count('/half')).toBe(before + 3);
    const { rows } = await limits.db.query(
      `SELECT node_id, status, output, warnings FROM runtime_run_steps WHERE run_id = $1 ORDER BY node_id`,
      [scoped('cap-loop')],
    );
    expect(rows).toEqual([
      { node_id: 'after', status: 'completed', output: 'after', warnings: null },
      { node_id: 'call', status: 'completed', output: null, warnings: [LOOP_TOO_LARGE] },
    ]);
    const called = await limits.db.query<{ status: string }>(
      `SELECT status FROM runtime_runs WHERE parent_run_id = $1`,
      [scoped('cap-loop')],
    );
    expect(called.rows).toEqual([{ status: 'completed' }]);
  }, 60_000);
});

/** A refusal is the step's recorded outcome, so a restart under no cap replays it (child processes, DBOS on). */
describe('step output cap across a restart (e2e, DBOS on)', () => {
  const fixture = new BigFixture();

  beforeAll(() => fixture.listen());
  afterAll(() => fixture.close());

  it('a step the cap refused stays refused after a restart with no cap, and its action is not called again', async () => {
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    const db = new Client({ connectionString: databaseUrl });
    await db.connect();
    const status = async (): Promise<string | undefined> =>
      (
        await db.query<{ status: string }>(`SELECT status FROM runtime_runs WHERE id = $1`, [
          scoped('restarted'),
        ])
      ).rows[0]?.status;
    const bigStep = async () =>
      (
        await db.query<{ error: string | null }>(
          `SELECT error FROM runtime_run_steps WHERE run_id = $1 AND node_id = 'big'`,
          [scoped('restarted')],
        )
      ).rows;
    let service = await bootService({
      service: THIS_SERVICE,
      databaseUrl,
      env: { STEP_OUTPUT_MAX_BYTES: String(CAP) },
    });
    try {
      const started = await fetch(`${service.base}/api/runs/async`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          run_id: 'restarted',
          workflow_ir: ir(
            [
              fetchStep(fixture.base, 'big'),
              say('lane'),
              irNode('gate', 'orchestr:wait_for_event', { topic: 'gate', timeout_ms: 600_000 }),
              say('after'),
            ],
            [edgeOn('big', 'lane', 0, 'error'), edgeOn('lane', 'gate'), edgeOn('gate', 'after')],
          ),
        }),
      });
      expect(started.status).toBe(201);
      await until(async () => (await status()) === 'waiting', 'the run parked after its error lane', 2_400);
      const refused = await bigStep();
      expect(refused).toEqual([{ error: expect.stringContaining(TOO_LARGE) }]);
      await service.crash();

      service = await bootService({
        service: THIS_SERVICE,
        databaseUrl,
        env: { STEP_OUTPUT_MAX_BYTES: '0' },
      });
      const sent = await fetch(`${service.base}/api/runs/restarted/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ topic: 'gate', payload: {} }),
      });
      expect(sent.status).toBe(200);
      await until(
        async () => (await status()) === 'completed',
        'the run completing after the restart',
        2_400,
      );

      expect(fixture.count('/big')).toBe(1);
      expect(await bigStep()).toEqual(refused);
    } finally {
      await service.crash();
      await db.end();
    }
  }, 180_000);

  it('a call left without its too large loop list stays so after a restart with no cap, and the workflow is not called again', async () => {
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    const db = new Client({ connectionString: databaseUrl });
    await db.connect();
    const post = async (base: string, path: string, body: unknown): Promise<Record<string, unknown>> => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.ok).toBe(true);
      return (await res.json()) as Record<string, unknown>;
    };
    const status = async (): Promise<string | undefined> =>
      (
        await db.query<{ status: string }>(`SELECT status FROM runtime_runs WHERE id = $1`, [
          scoped('looped'),
        ])
      ).rows[0]?.status;
    const callStep = async () =>
      (
        await db.query(
          `SELECT status, output, warnings FROM runtime_run_steps WHERE run_id = $1 AND node_id = 'call'`,
          [scoped('looped')],
        )
      ).rows;
    const asked = fixture.count('/half');
    let service = await bootService({
      service: THIS_SERVICE,
      databaseUrl,
      env: { STEP_OUTPUT_MAX_BYTES: String(CAP) },
    });
    try {
      const { workflow_id } = await post(service.base, '/api/deploy', {
        workflow_json: halfLoop(fixture.base),
      });
      await post(service.base, '/api/runs/async', {
        run_id: 'looped',
        workflow_ir: ir(
          [
            irNode('call', 'orchestr:call_workflow', { workflow_id }),
            irNode('gate', 'orchestr:wait_for_event', { topic: 'gate', timeout_ms: 600_000 }),
            say('after'),
          ],
          chain(['call', 'gate', 'after']),
        ),
      });
      await until(async () => (await status()) === 'waiting', 'the run parked after its call', 2_400);
      const left = [{ status: 'completed', output: null, warnings: [LOOP_TOO_LARGE] }];
      expect(await callStep()).toEqual(left);
      await service.crash();

      service = await bootService({
        service: THIS_SERVICE,
        databaseUrl,
        env: { STEP_OUTPUT_MAX_BYTES: '0' },
      });
      await post(service.base, '/api/runs/looped/events', { topic: 'gate', payload: {} });
      await until(
        async () => (await status()) === 'completed',
        'the run completing after the restart',
        2_400,
      );

      expect(await callStep()).toEqual(left);
      expect(fixture.count('/half')).toBe(asked + 3);
    } finally {
      await service.crash();
      await db.end();
    }
  }, 180_000);
});

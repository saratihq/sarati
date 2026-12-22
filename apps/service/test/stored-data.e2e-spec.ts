import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import request from 'supertest';

import { ir, irNode } from './support/golden-docs';
import { bootLimitsApp, chain, edgeOn, type LimitsApp, runRow, until } from './support/limits-fixture';

const TOO_DEEP = 'This data is nested too deeply: more than 200 levels.';
const TOO_MANY = 'This data has too many small pieces to store: split it into smaller parts.';
const nestedText = (levels: number): string => `${'{"category":'.repeat(levels)}"shoes"${'}'.repeat(levels)}`;
const categories = JSON.parse(nestedText(300)) as Record<string, unknown>;
const say = (id: string, text: string) => irNode(id, 'text.concat', { texts: [text], separator: '' });

/** Data DBOS could not store (constitution row 28), at every way into a run but the deliveries `intake-admission` sends. */
describe('data nested too deeply or in too many pieces (e2e, DBOS on)', () => {
  // Answers `/deep` with 300,000 lists inside one another, and `/heavy` with values the serializer marks one by one.
  const met: Array<() => void> = [];
  const shop = createServer((req, res) => {
    if (req.url === '/meet') return void met.push(() => res.end('ok'));
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/deep') return res.end(`${'['.repeat(300_000)}${']'.repeat(300_000)}`);
    if (req.url === '/heavy') {
      return res.end(`{"${'k'.repeat(100_000)}":[${new Array(200).fill('-0').join()}]}`);
    }
    if (req.url === '/page') return res.end(JSON.stringify({ text: 'x'.repeat(3_500_000) }));
    return res.end('{"ok":true}');
  });
  const read = (id: string, path: string, parameters: Record<string, unknown> = {}) =>
    irNode(id, 'http.send_request', {
      method: 'GET',
      url: `http://127.0.0.1:${(shop.address() as AddressInfo).port}${path}`,
      ...parameters,
    });
  let limits: LimitsApp;
  const http = () => request(limits.app.getHttpServer());
  const run = (runId: string, nodes: unknown[], edges: unknown[], more: Record<string, unknown> = {}) =>
    http()
      .post('/api/runs/from-ir')
      .send({ run_id: runId, workflow_ir: ir(nodes, edges), ...more });
  const stepErrors = async (runId: string): Promise<Record<string, string | null>> =>
    Object.fromEntries(
      (
        await limits.db.query<{ node_id: string; error: string | null }>(
          `SELECT s.node_id, s.error FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id
            WHERE r.run_id = $1`,
          [runId],
        )
      ).rows.map((s) => [s.node_id, s.error]),
    );

  beforeAll(async () => {
    await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
    limits = await bootLimitsApp({});
  }, 60_000);

  afterAll(async () => {
    await limits.close();
    shop.closeAllConnections();
    await new Promise((resolve) => shop.close(resolve));
  }, 60_000);

  it('the runs API answers 400 with the reason before any run exists, for a body a million levels deep too', async () => {
    const refused = await run('deep-trigger', [say('hello', 'hi')], [], { trigger_payload: categories });
    expect([refused.status, refused.body]).toEqual([400, { detail: TOO_DEEP, code: 'data_too_deep' }]);
    for (const [payload, detail] of [
      [`${'['.repeat(1_000_000)}${']'.repeat(1_000_000)}`, TOO_DEEP],
      [`[${'{},'.repeat(500_000)}{}]`, TOO_MANY],
    ]) {
      const res = await http()
        .post('/api/runs/from-ir')
        .set('Content-Type', 'application/json')
        .send(`{"run_id":"deep-trigger","trigger_payload":{"items":${payload}}}`);
      expect([res.status, res.body.detail]).toEqual([400, detail]);
    }
    await expect(runRow(limits.db, 'deep-trigger')).rejects.toThrow('no run');
  }, 60_000);

  it('an MCP call is answered a JSON-RPC error that carries the reason and the id of the call', async () => {
    const call = {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'orchestr_list_workflows', arguments: { categories } },
    };
    const post = (body: object) =>
      http().post('/mcp').set('Accept', 'application/json, text/event-stream').send(body);
    const error = { code: -32602, message: TOO_DEEP, data: { code: 'data_too_deep' } };
    const answered = await post(call);
    expect([answered.status, answered.body]).toEqual([200, { jsonrpc: '2.0', id: 7, error }]);
    const batch = await post([call]);
    expect([batch.status, batch.body]).toEqual([400, { jsonrpc: '2.0', id: null, error }]);
  });

  it('an approval answered with such data is refused, and the run keeps waiting for an answer it can take', async () => {
    const wait = irNode('approve', 'orchestr:wait_for_event', { topic: 'approval', timeout_minutes: 5 });
    const started = run(
      'deep-answer',
      [wait, irNode('after', 'text.concat', { texts: ['{{approve.note}}'], separator: '' })],
      chain(['approve', 'after']),
    ).then((res) => res);
    await until(
      async () =>
        (
          await limits.db.query(
            `SELECT 1 FROM runtime_runs WHERE run_id = 'deep-answer' AND status = 'waiting'`,
          )
        ).rowCount === 1,
      'the run wait',
    );
    const answer = (payload: unknown) =>
      http().post('/api/runs/deep-answer/events').send({ topic: 'approval', payload });

    const refused = await answer({ note: categories });
    expect([refused.status, refused.body.detail]).toEqual([400, TOO_DEEP]);
    expect(await runRow(limits.db, 'deep-answer')).toMatchObject({ status: 'waiting' });

    expect((await answer({ note: 'fine' })).status).toBeLessThan(300);
    const ended = await started;
    expect(ended.body.outputs.after).toBe('fine');
  }, 60_000);

  it('a step that reads such data fails with the reason while the service goes on; its error output or Continue takes it', async () => {
    const failed = await run(
      'deep-step',
      [read('shop', '/deep'), say('after', 'x')],
      chain(['shop', 'after']),
    );
    expect([failed.status, failed.body.detail]).toEqual([422, expect.stringContaining(TOO_DEEP)]);
    expect(await stepErrors('deep-step')).toEqual({ shop: expect.stringContaining(TOO_DEEP) });

    const caught = await run(
      'deep-caught',
      [
        read('shop', '/deep'),
        irNode('tell', 'text.concat', { texts: ['{{shop.error.message}}'], separator: '' }),
      ],
      [edgeOn('shop', 'tell', 1, 'error')],
    );
    expect(JSON.stringify(caught.body.outputs?.tell)).toContain(TOO_DEEP);
    await http().get('/api/health').expect(200);
  }, 60_000);

  it('steps whose data adds up to more than one run may hold end the run at the step that goes over', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `page${i + 1}`);
    const res = await run(
      'heavy-run',
      ids.map((id) => read(id, '/heavy')),
      chain(ids),
    );
    expect([res.status, res.body.code]).toEqual([422, 'run_data_too_many_pieces']);
    const errors = await stepErrors('heavy-run');
    const failed = Object.keys(errors).filter((id) => errors[id] !== null);
    expect(failed).toHaveLength(1);
    expect(errors[failed[0]!]).toMatch(/^This run holds too many small pieces of data/);
    expect(await runRow(limits.db, 'heavy-run')).toMatchObject({ status: 'error' });
  }, 60_000);

  it('called workflows that hold too much together are refused while the others finish, and pass one after the other', async () => {
    const pages = ['page1', 'page2', 'page3'];
    const deployed = await http()
      .post('/api/deploy')
      .send({
        workflow_json: ir(
          [
            irNode('trigger', 'orchestr:tool_trigger', {
              tool_name: 'work',
              description: 'Reads',
              inputs: [],
            }),
            ...pages.map((id) => read(id, '/page')),
            read('meet', '/meet'),
            say('answer', 'read'),
          ],
          chain(['trigger', ...pages, 'meet', 'answer']),
        ),
      });
    const calls = Array.from({ length: 8 }, (_, i) => `call${i}`).map((id) =>
      irNode(id, 'orchestr:call_workflow', {
        workflow_id: deployed.body.workflow_id,
        input: {},
        onError: 'continue',
      }),
    );
    const called = async (status: string): Promise<number> =>
      (
        await limits.db.query(`SELECT 1 FROM runtime_runs WHERE source = 'sub_workflow' AND status = $1`, [
          status,
        ])
      ).rowCount ?? 0;

    const together = run('called-together', calls, []).then((res) => res);
    await until(async () => met.length + (await called('error')) === 8, 'eight called runs to meet or fail');
    const refused = await called('error');
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(8);
    met.splice(0).forEach((answer) => answer());
    const outputs = Object.values((await together).body.outputs as Record<string, unknown>);
    const errors = outputs.filter((output) => JSON.stringify(output).includes('running side by side'));
    expect([outputs.length, errors.length]).toEqual([8, refused]);

    const inTurn = run('called-in-turn', calls, chain(calls.map((call) => call.id))).then((res) => res);
    const answering = setInterval(() => met.splice(0).forEach((answer) => answer()), 20);
    const ended = await inTurn.finally(() => clearInterval(answering));
    expect(JSON.stringify(ended.body.outputs)).not.toContain('running side by side');
    expect(await called('error')).toBe(refused);
  }, 120_000);
});

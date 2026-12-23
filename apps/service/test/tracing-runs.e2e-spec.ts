import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from 'pg';

import { Collector, type SentEntry } from './support/collector';
import { ir, irEdge, irNode } from './support/golden-docs';
import { deploy } from './support/golden-outcome';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** In every place of a workflow and of its run that takes a text; no byte that leaves may hold it. */
const MARK = 'key-7';
/** A name like a word of ours, so that only where a step's id comes from can keep it back. */
const NAME = 'annabellina';
const MOCK_USER_ID = '00000000-0000-0000-0000-000000000001';

const callable = (tool_name: string) =>
  irNode('trigger', 'orchestr:tool_trigger', { tool_name, description: MARK, inputs: [] });
/** A workflow of `steps`, one after the other. */
const inARow = (name: string, ...steps: ReturnType<typeof irNode>[]) => {
  const nodes = [callable(name), ...steps];
  const edges = steps.map((step, i) => irEdge(nodes[i]!.id, step.id));
  return { ...ir(nodes, edges), name };
};
const code = (id: string, js: string, more = {}) =>
  irNode(id, 'orchestr:code', { language: 'js', code: js, ...more });
const approval = irNode('approve', 'orchestr:wait_for_event', { topic: 'approval', timeout_ms: 600_000 });

describe('what tracing sends of runs and their steps (e2e, spawned service, DBOS on, a collector on this machine)', () => {
  let databaseUrl: string;
  let db: Client;
  let service: ServiceProcess | undefined;
  let collector: Collector;
  let otlp: string;
  let app: Server;
  let appUrl: string;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    app = createServer((_req, res) => res.writeHead(401).end(`${MARK}-answer`));
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}/${MARK}-path`;
  }, 60_000);
  beforeEach(async () => {
    collector = new Collector(200);
    otlp = `http://127.0.0.1:${await collector.listen()}`;
  });
  afterEach(async () => {
    await service?.crash();
    collector.close();
  });
  afterAll(async () => {
    app.close();
    await db.end();
  });

  const boot = async (env: Record<string, string> = {}): Promise<void> => {
    service = await bootService({
      service: THIS_SERVICE,
      databaseUrl,
      env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '', OTEL_EXPORTER_OTLP_ENDPOINT: otlp, ...env },
    });
  };
  async function post(
    path: string,
    body: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${service!.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
    for (let i = 0; i < 300; i++) {
      if (await holds()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`never: ${what}\n${service!.log().slice(-4_000)}`);
  }
  const row = async (runId: string): Promise<{ status: string; started_at: Date; parked: string }> =>
    (
      await db.query(
        `SELECT r.status, r.started_at,
                (SELECT count(*) FROM runtime_run_steps s WHERE s.run_id = r.id AND s.waiting_topic IS NOT NULL) AS parked
           FROM runtime_runs r WHERE r.id = $1`,
        [`${MOCK_USER_ID}:${runId}`],
      )
    ).rows[0];
  const parked = (runId: string) => until(`${runId} parked`, async () => (await row(runId)).parked === '1');
  const ended = (runId: string, status: string) =>
    until(`${runId} ${status}`, async () => (await row(runId)).status === status);

  const kind = ({ attributes }: SentEntry) => attributes['sarati.kind'];
  const under = (above: SentEntry) =>
    collector.entries().filter((entry) => entry.parent === above.id && kind(entry) !== undefined);
  const sent = (): string => Buffer.concat(collector.deliveries.map(({ body }) => body)).toString('latin1');

  it('each run under its request and each step under its run, by what they do and how they went, and nothing anybody wrote', async () => {
    await boot();
    const child = await deploy(service!.base, inARow(`${MARK}-child`, code(NAME, `return "${MARK}-inner"`)));
    const parent = await deploy(
      service!.base,
      inARow(
        `${MARK}-parent`,
        irNode(NAME, 'text.concat', { texts: [`${MARK}-text`, 'y'], separator: '' }),
        irNode(`${MARK}-refused`, 'http.send_request', {
          method: 'GET',
          url: `${appUrl}?any=${MARK}`,
          onError: 'continue',
        }),
        code(`${MARK}-thrown`, `throw new Error("${MARK}-error")`, { onError: 'continue' }),
        irNode(`${MARK}-called`, 'orchestr:call_workflow', { workflow_id: child }),
        irNode(`${MARK}-asked`, 'orchestr:agent', {
          model: { provider: 'claude', model: `claude-${MARK}` },
          system_prompt: MARK,
          input: MARK,
          max_steps: 1,
          onError: 'continue',
        }),
      ),
    );
    const invoked = await post(`/api/workflows/${parent}/invoke`, { arguments: {} });
    expect(invoked).toMatchObject({ status: 200, body: { status: 'completed' } });
    await service!.terminate();

    const entries = collector.entries();
    const request = entries.find(({ name }) => name === 'POST /api/workflows/:workflowId/invoke')!;
    const [run, ...others] = under(request);
    expect(others).toEqual([]);
    const fingerprint = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 16);
    expect(run).toMatchObject({
      name: 'run',
      failed: false,
      attributes: {
        'sarati.kind': 'run',
        'sarati.run.id': invoked.body.run_id,
        'sarati.workflow': fingerprint(parent),
        'sarati.steps.count': 5,
        'sarati.steps.failed': 3,
      },
    });
    // How a person finds the workflow of a run they see there, as the docs say it.
    const found = await db.query(
      `SELECT id FROM workflows WHERE encode(sha256(id::text::bytea), 'hex') LIKE $1 || '%'`,
      [run!.attributes['sarati.workflow']],
    );
    expect(found.rows).toEqual([{ id: parent }]);

    const steps = under(run!);
    expect(steps.map(({ name, failed, attributes }) => [name, failed, attributes['error.type']])).toEqual([
      ['text.concat', false, undefined],
      ['http.send_request', true, '401'],
      ['code', true, 'error'],
      ['workflow', false, undefined],
      ['model', true, 'error'],
    ]);
    const [called] = under(steps[3]!);
    expect(called).toMatchObject({
      name: 'run',
      attributes: { 'sarati.workflow': fingerprint(child), 'sarati.steps.count': 1 },
    });
    expect(under(called!).map(({ name }) => name)).toEqual(['code']);
    expect(new Set([request, run, ...steps, called].map((entry) => entry!.trace)).size).toBe(1);

    // Of every id only those of runs leave, which open nothing without a sign-in.
    const uuids = sent().match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi) ?? [];
    expect([...new Set(uuids)]).toEqual([invoked.body.run_id]);
    for (const secret of [MARK, NAME, parent, child, MOCK_USER_ID]) {
      expect([secret, sent().includes(secret)]).toEqual([secret, false]);
    }
  }, 120_000);

  it('counts a run’s queries on the run, also those after its request was answered', async () => {
    await boot();
    const started = await post('/api/runs/async', {
      run_id: 'afterwards',
      workflow_ir: inARow('any', code('a', 'return 1'), code('b', 'return 2'), code('c', 'return 3')),
    });
    expect(started.status).toBe(201);
    await ended('afterwards', 'completed');
    await service!.terminate();
    const [request, run] = ['POST /api/runs/async', 'run'].map((name) =>
      collector.entries().find((entry) => entry.name === name),
    );
    expect(run!.endNs).toBeGreaterThan(request!.endNs);
    expect(run!.attributes['sarati.queries.count']).toBeGreaterThan(15);
    expect(request!.attributes['sarati.queries.count']).toBeGreaterThan(3);
  }, 120_000);

  it('a run a crash cut off as one, begun when it was and in the trace of its request, and no step twice', async () => {
    await boot();
    const doc = inARow('any', code('before', 'return 1'), approval, code('after', 'return 2'));
    const runId = `${MARK}-chosen`;
    expect((await post('/api/runs/async', { run_id: runId, workflow_ir: doc })).status).toBe(201);
    await parked(runId);
    await until('the first step and the request sent', () => {
      const names = collector.entries().map(({ name }) => name);
      return names.includes('code') && names.includes('POST /api/runs/async');
    });
    const request = collector.entries().find(({ name }) => name === 'POST /api/runs/async')!;
    await service!.crash();
    expect(collector.entries().filter((entry) => kind(entry) === 'run')).toEqual([]);

    await boot();
    expect((await post(`/api/runs/${runId}/events`, { topic: 'approval', payload: {} })).status).toBe(200);
    await ended(runId, 'completed');
    await service!.terminate();

    const [run, ...others] = collector.entries().filter((entry) => kind(entry) === 'run');
    expect(others).toEqual([]);
    expect(run).toMatchObject({ trace: request.trace, parent: request.id, failed: false });
    expect(run!.startNs).toBe(BigInt((await row(runId)).started_at.getTime()) * 1_000_000n);
    // Counted with the one taken from the run's record, which was not run again.
    expect(run!.attributes['sarati.steps.count']).toBe(2);
    expect(under(run!).map(({ name }) => name)).toEqual(['code', 'code']);
    // Chosen by its caller, so it can be any text.
    expect(run!.attributes['sarati.run.id']).toBeUndefined();
    expect(sent().includes(MARK)).toBe(false);
  }, 180_000);

  it('a cancelled run as that and not as failed, and one that failed as failed', async () => {
    await boot();
    const waits = { run_id: 'cancelled', workflow_ir: inARow('any', approval) };
    expect((await post('/api/runs/async', waits)).status).toBe(201);
    await parked('cancelled');
    expect((await post('/api/runs/cancelled/cancel', {})).status).toBe(200);
    await ended('cancelled', 'cancelled');
    await until('the cancelled run sent', () => collector.entries().some(({ name }) => name === 'run'));
    const fails = { run_id: 'failed', workflow_ir: inARow('any', code('a', 'throw new Error("no")')) };
    expect((await post('/api/runs/async', fails)).status).toBe(201);
    await ended('failed', 'error');
    await service!.terminate();
    const runs = collector.entries().filter(({ name }) => name === 'run');
    expect(runs.map(({ failed, attributes }) => [failed, attributes['sarati.cancelled']])).toEqual([
      [false, true],
      [true, undefined],
    ]);
  }, 120_000);

  it('a dry run, which stays in this process, like any other', async () => {
    await boot();
    const doc = inARow('any', code('a', 'return 1'));
    const dry = await post('/api/runs/from-ir', { workflow_ir: doc, dry_run: true });
    expect(dry.status).toBe(201);
    await service!.terminate();
    const request = collector.entries().find(({ name }) => name === 'POST /api/runs/from-ir')!;
    const [run] = under(request);
    expect(run).toMatchObject({ name: 'run', attributes: { 'sarati.run.id': dry.body.run_id } });
    expect(under(run!).map(({ name }) => name)).toEqual(['code']);
  }, 120_000);
});

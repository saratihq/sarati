import { Client } from 'pg';

import { ir, irNode } from './support/golden-docs';
import { callStep, chain, edgeOn, HitFixture, MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, STOP_BOUND_MS, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase, withDatabase } from './support/test-db';

/** What a stop with nothing at work may take: booting's own work aside, only closing. */
const AT_ONCE_MS = 3_000;

/** How often an app's step asks before one try of it has failed. */
const ONE_TRY = 4;

const delay = (id: string) => irNode(id, 'orchestr:wait_for_duration', { amount: 30, unit: 'minutes' });

/** The service, a process of its own with DBOS on, stopped by SIGTERM as an update stops it. */
describe('a stop ends in time, and the next start goes on where it left off (e2e, DBOS on)', () => {
  const fixture = new HitFixture();
  let databaseUrl = '';
  let db: Client;
  let dbos: Client;
  let service: ServiceProcess;

  const boot = async () => {
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
  };

  const post = (path: string, body: unknown) =>
    fetch(`${service.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const start = async (runId: string, nodes: unknown[], edges: unknown[]) => {
    const started = await post('/api/runs/async', { run_id: runId, workflow_ir: ir(nodes, edges) });
    expect([started.status, started.ok ? '' : await started.text()]).toEqual([201, '']);
  };

  const row = async (runId: string) =>
    (
      await db.query<{ status: string; error: string | null }>(
        `SELECT status, error FROM runtime_runs WHERE id = $1`,
        [`${MOCK_USER_ID}:${runId}`],
      )
    ).rows[0];

  const workflowStatus = async (runId: string) =>
    (
      await dbos.query<{ status: string }>(
        `SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`,
        [`${MOCK_USER_ID}:${runId}`],
      )
    ).rows[0]?.status;

  const becomes = (runId: string, status: string) =>
    until(async () => (await row(runId))?.status === status, `${runId} ${status}`);

  const stop = async (): Promise<number> => {
    const signalled = Date.now();
    await service.terminate();
    return Date.now() - signalled;
  };

  const approve = async (runId: string) => {
    const sent = await post(`/api/runs/${runId}/events`, { topic: 'ok', payload: { approved: true } });
    expect(sent.status).toBeLessThan(300);
  };

  beforeAll(async () => {
    await fixture.listen();
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await boot();
    dbos = new Client({
      connectionString: withDatabase(databaseUrl, `${new URL(databaseUrl).pathname.slice(1)}_dbos`),
    });
    await dbos.connect();
  }, 120_000);

  afterAll(async () => {
    fixture.releaseAll();
    await service.crash();
    await db.end();
    await dbos.end();
    await fixture.close();
  }, 30_000);

  it('ends at once while every run only waits: for an approval, in a delay, in a called workflow’s delay, or to try again', async () => {
    const callable = {
      ...ir(
        [
          irNode('trigger', 'orchestr:tool_trigger', {
            tool_name: 'rests',
            description: 'rests',
            inputs: [],
          }),
          delay('inner'),
        ],
        [edgeOn('trigger', 'inner')],
      ),
      name: 'rests',
    };
    const deployed = await post('/api/deploy', { workflow_json: callable });
    const { workflow_id } = (await deployed.json()) as { workflow_id: string };
    await start(
      'approval',
      [
        callStep(fixture.base, 'before'),
        irNode('ok', 'orchestr:wait_for_event', { topic: 'ok', timeout_ms: 3_600_000 }),
        callStep(fixture.base, 'after'),
      ],
      chain(['before', 'ok', 'after']),
    );
    await start('calls', [irNode('call', 'orchestr:call_workflow', { workflow_id })], []);
    await start('delayed', [delay('nap'), callStep(fixture.base, 'rested')], chain(['nap', 'rested']));
    fixture.fail('/flaky');
    const flaky = callStep(fixture.base, 'flaky');
    await start(
      'retries',
      [{ ...flaky, parameters: { ...flaky.parameters, retry: { maxAttempts: 3, backoffMs: 60_000 } } }],
      [],
    );
    await fixture.untilHit('/flaky', ONE_TRY);
    await becomes('approval', 'waiting');
    await until(
      async () =>
        (
          await db.query(
            `SELECT 1 FROM runtime_run_steps WHERE node_id IN ('nap', 'inner') AND waiting_topic IS NOT NULL`,
          )
        ).rows.length === 2,
      'both delays parked',
    );

    const took = await stop();

    expect(took).toBeLessThan(AT_ONCE_MS);
    expect(service.log()).toContain('Shutting down: 4 run(s) go on at the next start');
    expect(service.log()).not.toMatch(/cut off/);

    await boot();
    await approve('approval');
    await becomes('approval', 'completed');
    expect(['/before', '/after'].map((path) => fixture.count(path))).toEqual([1, 1]);
  }, 120_000);

  it('waits for the steps at work and records each, begins none after the signal, and still answers a caller who waits for the run', async () => {
    for (const path of ['/quick', '/slow', '/asked1', '/last']) fixture.hold(path);
    const steps = ['quick', 'quick2', 'slow', 'slow2'];
    await start(
      'branches',
      steps.map((id) => callStep(fixture.base, id)),
      [edgeOn('quick', 'quick2'), edgeOn('slow', 'slow2')],
    );
    const cancelled = ['last', 'never'];
    await start(
      'cancelled',
      cancelled.map((id) => callStep(fixture.base, id)),
      chain(cancelled),
    );
    const asked = ['asked1', 'asked2', 'asked3'];
    const answered = post('/api/runs/from-ir', {
      run_id: 'asked',
      workflow_ir: ir(
        asked.map((id) => callStep(fixture.base, id)),
        chain(asked),
      ),
    });
    for (const path of ['/quick', '/slow', '/asked1', '/last']) await fixture.untilHit(path);

    const stopped = stop();
    await new Promise((r) => setTimeout(r, 500));
    for (const path of ['/quick', '/last', '/asked1']) fixture.release(path);
    const reply = await answered;
    expect(reply.status).toBe(201);
    expect(((await reply.json()) as { outputs: object }).outputs).toHaveProperty('asked3');
    await new Promise((r) => setTimeout(r, 1_500));
    const released = Date.now();
    fixture.release('/slow');
    await stopped;

    expect(Date.now() - released).toBeLessThan(AT_ONCE_MS);
    expect(service.log()).not.toMatch(/cut off/);
    expect(['/quick2', '/slow2', '/never'].map((path) => fixture.count(path))).toEqual([0, 0, 0]);

    // A cancel DBOS has not heard of: its first write, the run's row, is all there is of it.
    await db.query(`UPDATE runtime_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [
      `${MOCK_USER_ID}:cancelled`,
    ]);
    await boot();
    await becomes('branches', 'completed');
    expect(steps.map((id) => fixture.count(`/${id}`))).toEqual([1, 1, 1, 1]);
    await until(async () => (await workflowStatus('cancelled')) !== 'PENDING', 'the cancelled run let go');
    expect(fixture.count('/never')).toBe(0);
    expect((await row('cancelled'))?.status).toBe('cancelled');
  }, 120_000);

  it('cuts off a step still at work when its time is up, names it, records no failure of it, and the next start runs it again', async () => {
    fixture.hold('/stuck');
    await start(
      'long',
      [callStep(fixture.base, 'done'), callStep(fixture.base, 'stuck')],
      chain(['done', 'stuck']),
    );
    await fixture.untilHit('/stuck');

    const took = await stop();

    expect(took).toBeLessThan(STOP_BOUND_MS);
    expect(service.log()).toContain(
      `cut off step(s) still at work 8000 ms into the stop, which the next start runs again: stuck of run ${MOCK_USER_ID}:long`,
    );
    expect(await row('long')).toEqual({ status: 'running', error: null });

    fixture.release('/stuck');
    await boot();
    await becomes('long', 'completed');
    expect(['/done', '/stuck'].map((path) => fixture.count(path))).toEqual([1, 2]);
  }, 120_000);
});

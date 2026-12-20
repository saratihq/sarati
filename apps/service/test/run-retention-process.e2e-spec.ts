import { Client } from 'pg';

import { ir, irNode } from './support/golden-docs';
import { chain, MOCK_USER_ID, until } from './support/limits-fixture';
import { waitingIn } from './support/lock-probes';
import { bootService, STOP_BOUND_MS, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

// Enough trees that a pass ignoring its stop, each held 2 s by its lock_timeout, could not end inside the grace.
const AGED = Array.from({ length: 10 }, (_, i) => `aged-${i}`);

/** Run retention in a service of its own: its boot pass, its schedule, and a stop that lands mid-pass (child processes, DBOS on). */
describe('run retention in the service (e2e, DBOS on)', () => {
  let databaseUrl = '';
  let db: Client;
  let service: ServiceProcess | undefined;
  const afterCleanup: Array<() => Promise<void>> = [];

  const boot = async (env: Record<string, string>): Promise<ServiceProcess> => {
    service = await bootService({ service: THIS_SERVICE, databaseUrl, env });
    return service;
  };

  const run = async (runId: string, nodes: Array<ReturnType<typeof irNode>>): Promise<void> => {
    const res = await fetch(`${service!.base}/api/runs/from-ir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: runId, workflow_ir: ir(nodes, chain(nodes.map((n) => n.id))) }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ run_id: runId });
  };

  const remaining = async (runIds: string[]): Promise<string[]> =>
    (
      await db.query<{ run_id: string }>(
        `SELECT run_id FROM runtime_runs WHERE run_id = ANY($1) ORDER BY run_id`,
        [runIds],
      )
    ).rows.map((r) => r.run_id);

  const age = (runIds: string[]) =>
    db.query(
      `UPDATE runtime_runs SET finished_at = finished_at - interval '2 hours' WHERE run_id = ANY($1)`,
      [runIds],
    );

  beforeEach(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
  });

  afterEach(async () => {
    await service?.crash();
    service = undefined;
    for (const cleanup of afterCleanup.splice(0)) await cleanup();
    await db.end();
  });

  it('with pg-boss off the boot pass deletes an aged run; with pg-boss on run-retention is scheduled every 15 min with no retries, also at RUN_HISTORY_MAX_AGE_HOURS=0', async () => {
    await boot({ RUN_HISTORY_MAX_AGE_HOURS: '1' });
    await run('aged', [irNode('say', 'text.concat', { texts: ['aged'], separator: '' })]);
    await service!.terminate();
    await age(['aged']);

    await boot({ RUN_HISTORY_MAX_AGE_HOURS: '1' });
    await until(async () => (await remaining(['aged'])).length === 0, 'the boot pass deleting the aged run');
    await service!.logged(
      'run history kept 1 h (RUN_HISTORY_MAX_AGE_HOURS); pruned at boot only (no pg-boss)',
    );
    await service!.logged('run retention: deleted 1 run(s) finished more than 1 h ago');
    await service!.terminate();

    for (const [hours, line] of [
      ['1', 'run history kept 1 h (RUN_HISTORY_MAX_AGE_HOURS); pruned at boot and every 15 min'],
      ['0', 'run history kept forever (RUN_HISTORY_MAX_AGE_HOURS=0)'],
    ] as const) {
      await db.query(`DELETE FROM pgboss.schedule WHERE name = 'run-retention'`).catch(() => undefined);
      await boot({ PGBOSS_ENABLED: 'true', RUN_HISTORY_MAX_AGE_HOURS: hours });
      await service!.logged(line);
      const schedule = await db.query(`SELECT name, cron FROM pgboss.schedule WHERE name = 'run-retention'`);
      expect(schedule.rows).toEqual([{ name: 'run-retention', cron: '*/15 * * * *' }]);
      const queue = await db.query(`SELECT retry_limit FROM pgboss.queue WHERE name = 'run-retention'`);
      expect(queue.rows).toEqual([{ retry_limit: 0 }]);
      await service!.terminate();
    }
  }, 240_000);

  it("a stop mid-pass exits inside the stop's grace, leaves every tree whole, and the next boot finishes the job", async () => {
    await boot({ RUN_HISTORY_MAX_AGE_HOURS: '1' });
    for (const id of AGED) {
      await run(id, [irNode('big', 'orchestr:code', { language: 'js', code: "return 'x'.repeat(50000);" })]);
    }
    await service!.terminate();
    await age(AGED);
    const system = new URL(databaseUrl);
    system.pathname = `${system.pathname}_dbos`;
    const dbos = new Client({ connectionString: system.toString() });
    await dbos.connect();
    afterCleanup.push(() => dbos.end());
    const workflows = async (): Promise<number> =>
      Number(
        (
          await dbos.query<{ n: string }>(
            `SELECT count(*) AS n FROM dbos.workflow_status WHERE workflow_uuid = ANY($1)`,
            [AGED.map((id) => `${MOCK_USER_ID}:${id}`)],
          )
        ).rows[0]!.n,
      );
    expect(await workflows()).toBe(AGED.length);

    const locker = new Client({ connectionString: databaseUrl });
    await locker.connect();
    let took = 0;
    try {
      await locker.query('BEGIN');
      const held = (await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await locker.query('LOCK TABLE runtime_blobs IN ACCESS EXCLUSIVE MODE');
      await boot({ RUN_HISTORY_MAX_AGE_HOURS: '1' });
      expect(
        await waitingIn(db, /^DELETE FROM runtime_blobs /, { behind: held, withinMs: 20_000 }),
      ).toHaveLength(1);
      const signalled = Date.now();
      await service!.terminate();
      took = Date.now() - signalled;
    } finally {
      await locker.query('COMMIT');
      await locker.end();
    }

    expect(took).toBeLessThan(STOP_BOUND_MS);
    const ended = /run retention: deleted 0 run\(s\)[^\n]*skipped (\d+) busy/.exec(service!.log());
    expect(Number(ended?.[1])).toBeLessThanOrEqual(2);
    expect(await remaining(AGED)).toHaveLength(AGED.length);
    const orphans = await db.query(
      `SELECT count(*)::int AS n FROM runtime_run_steps s WHERE NOT EXISTS (SELECT 1 FROM runtime_runs r WHERE r.id = s.run_id)`,
    );
    expect(orphans.rows).toEqual([{ n: 0 }]);

    await boot({ RUN_HISTORY_MAX_AGE_HOURS: '1' });
    await until(async () => (await remaining(AGED)).length === 0, 'the next boot deleting every aged tree');
    expect(await workflows()).toBe(0);
  }, 240_000);
});

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M079_FILE = '079_failure_emails.sql';
const M079 = readFileSync(join(__dirname, '..', 'db', 'migrations', M079_FILE), 'utf8');
// What 079 makes, 083 adds to.
const M083_FILE = '083_trigger_trouble.sql';
const M083 = readFileSync(join(__dirname, '..', 'db', 'migrations', M083_FILE), 'utf8');
const TABLES = `('runtime_runs', 'failure_alerts', 'failure_emails', 'failure_email_opt_outs', 'refused_addresses', 'runtime_trigger_activations')`;

const SHAPE = `SELECT json_build_object(
   'columns', (SELECT json_agg(json_build_array(table_name, column_name, data_type, is_nullable, column_default) ORDER BY table_name, column_name)
                 FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ${TABLES}),
   'indexes', (SELECT json_agg(indexdef ORDER BY indexname) FROM pg_indexes WHERE schemaname = 'public' AND tablename IN ${TABLES}),
   'constraints', (SELECT json_agg(json_build_array(conrelid::regclass::text, conname, pg_get_constraintdef(oid)) ORDER BY conrelid::regclass::text, conname)
                     FROM pg_constraint WHERE conrelid IN (SELECT to_regclass('public.' || t) FROM unnest(ARRAY['runtime_runs', 'failure_alerts', 'failure_emails', 'failure_email_opt_outs']) t))) AS shape`;

describe('migrations 079 and 083: failed runs counted once, a trigger in trouble, and the emails about both (scratch DB)', () => {
  let upgraded: Client;
  let writer: Client;
  let fresh: Client;
  let upgradedPid: number;

  const probed = async (db: Client, file = M079_FILE): Promise<boolean> =>
    ((await db.query(CANARIES.find((c) => c.migration === file)!.probe)).rowCount ?? 0) > 0;
  const failedRun = async (db: Client): Promise<string> => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, started_at, finished_at, source)
       VALUES ($1, $1, gen_random_uuid(), 'p', 'error', now(), now(), 'trigger')`,
      [id],
    );
    return id;
  };
  const counted = async (): Promise<Record<string, boolean>> =>
    Object.fromEntries(
      (
        await upgraded.query<{ id: string; failure_counted: boolean }>(
          `SELECT id, failure_counted FROM runtime_runs`,
        )
      ).rows.map((row) => [row.id, row.failure_counted]),
    );

  // Asks Postgres who holds `work` up until it ends, so how long it takes says nothing.
  const waitsOnWriter = async (work: Promise<unknown>): Promise<boolean> => {
    let ended = false;
    const end = (): void => void (ended = true);
    void work.then(end, end);
    while (!ended) {
      const { rows } = await writer.query<{ waits: boolean }>(
        `SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waits`,
        [upgradedPid],
      );
      if (rows[0]!.waits) return true;
    }
    return false;
  };

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    upgraded = new Client({ connectionString: url });
    writer = new Client({ connectionString: url });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), writer.connect(), fresh.connect()]);
    upgradedPid = (await upgraded.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
    await upgraded.query(
      `DROP TABLE refused_addresses, failure_email_opt_outs, failure_emails, failure_alerts`,
    );
    await upgraded.query(`ALTER TABLE runtime_runs DROP COLUMN failure_counted`);
  }, 60_000);

  afterAll(async () => {
    await writer.query('ROLLBACK').catch(() => undefined);
    await Promise.all([upgraded.end(), writer.end(), fresh.end()]);
  });

  it('makes what a fresh database has; the runs from before it are counted already and those after it are not; run again it changes nothing and waits on no writer; the canary finds each part', async () => {
    const before = await failedRun(upgraded);
    expect(await probed(upgraded)).toBe(false);
    await upgraded.query(M079);
    await upgraded.query(M083);
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    expect([await probed(upgraded), await probed(fresh)]).toEqual([true, true]);
    const after = await failedRun(upgraded);
    expect(await counted()).toEqual({ [before]: true, [after]: false });

    await writer.query('BEGIN');
    await writer.query(`LOCK TABLE runtime_runs, users, workflows, environments IN ROW EXCLUSIVE MODE`);
    const again = upgraded.query(M079);
    const waited = await waitsOnWriter(again).finally(() => writer.query('ROLLBACK'));
    await again;
    expect(waited).toBe(false);
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    expect(await counted()).toEqual({ [before]: true, [after]: false });

    await upgraded.query(`DROP INDEX ix_runtime_runs_failures_uncounted`);
    expect(await probed(upgraded)).toBe(false);
    await upgraded.query(`DROP TABLE failure_email_opt_outs`);
    await upgraded.query(M079);
    expect(await probed(upgraded)).toBe(true);
  }, 60_000);

  it('083 adds to the counts and the emails already there what a fresh database has, leaves what they say as it is, and run again waits on no writer', async () => {
    await upgraded.query(`ALTER TABLE runtime_trigger_activations DROP COLUMN fault`);
    await upgraded.query(`ALTER TABLE failure_emails DROP COLUMN trigger_trouble`);
    await upgraded.query(`ALTER TABLE failure_alerts DROP COLUMN trigger_trouble, DROP COLUMN trigger_ended_at,
      ALTER COLUMN failures DROP DEFAULT, ALTER COLUMN first_failed_at SET NOT NULL,
      ALTER COLUMN last_failed_at SET NOT NULL, ALTER COLUMN last_run_id SET NOT NULL`);
    await upgraded.query(
      `WITH w AS (INSERT INTO workflows (id, name, created_at, updated_at) VALUES (gen_random_uuid(), 'w', now(), now()) RETURNING id),
            o AS (INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES (gen_random_uuid(), 'o', false, now(), now()) RETURNING id),
            e AS (INSERT INTO environments (org_id, name, is_prod) SELECT id, 'live', true FROM o RETURNING id)
       INSERT INTO failure_alerts (workflow_id, environment_id, failures, first_failed_at, last_failed_at, last_run_id, emails)
       SELECT w.id, e.id, 3, now(), now(), 'run', 2 FROM w, e`,
    );
    expect(await probed(upgraded, M083_FILE)).toBe(false);

    await upgraded.query(M083);
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    expect([await probed(upgraded, M083_FILE), await probed(fresh, M083_FILE)]).toEqual([true, true]);
    expect(
      (await upgraded.query(`SELECT failures, emails, trigger_trouble, trigger_ended_at FROM failure_alerts`))
        .rows,
    ).toEqual([{ failures: 3, emails: 2, trigger_trouble: null, trigger_ended_at: null }]);

    await writer.query('BEGIN');
    await writer.query(
      `LOCK TABLE runtime_trigger_activations, failure_alerts, failure_emails IN ROW EXCLUSIVE MODE`,
    );
    const again = upgraded.query(M083);
    const waited = await waitsOnWriter(again).finally(() => writer.query('ROLLBACK'));
    await again;
    expect(waited).toBe(false);
  }, 60_000);
});

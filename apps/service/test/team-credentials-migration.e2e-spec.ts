import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

import { Client } from 'pg';

import { insertApiKey } from './support/api-keys';
import { insertPersonalOrgs } from './support/personal-org';
import { THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** What the image runs before the service: every migration, in order, on the database; what 080 printed. */
async function migrate(databaseUrl: string): Promise<string[]> {
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['scripts/migrate-db.mjs'], {
    cwd: THIS_SERVICE,
    env: { ...process.env, DATABASE_URL: databaseUrl },
  });
  return `${stdout}${stderr}`.split('\n').filter((line) => line.startsWith('080 '));
}

const SHAPE = `
  SELECT (SELECT json_agg(json_build_array(c.conname, pg_get_constraintdef(c.oid)) ORDER BY c.conname) FROM pg_constraint c
           WHERE c.conrelid IN ('api_keys'::regclass, 'runtime_runs'::regclass)) AS constraints,
         (SELECT json_agg(i.indexdef ORDER BY i.indexname) FROM pg_indexes i WHERE i.tablename = 'api_keys') AS indexes,
         (SELECT json_agg(json_build_array(a.table_name, a.column_name, a.data_type, a.is_nullable) ORDER BY a.table_name, a.column_name)
            FROM information_schema.columns a WHERE a.table_name IN ('runtime_runs', 'idempotency_keys')) AS columns`;

/** 080 on a database as the release before it left it, through `db:migrate`, which re-runs it on every boot. Scratch DBs. */
describe('migration 080: a key goes with its holder’s membership, and a run names who started it (scratch DBs)', () => {
  let databaseUrl = '';
  let db: Client;
  let fresh: Client;
  const ada = randomUUID();
  const bo = randomUUID();
  const adaHome = randomUUID();
  const team = randomUUID();

  const names = async (): Promise<string[]> =>
    (await db.query<{ name: string }>(`SELECT name FROM api_keys ORDER BY name`)).rows.map((r) => r.name);
  const run = (kind: string | null, id: string | null): Promise<unknown> =>
    db.query(
      `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, started_by_kind, started_by_id)
       VALUES (gen_random_uuid()::text, 'r', $1, 'p', $2, $3)`,
      [ada, kind, id],
    );

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([db.connect(), fresh.connect()]);
    await db.query(`ALTER TABLE api_keys DROP CONSTRAINT api_keys_membership_fkey`);
    await db.query(`DROP INDEX ix_api_keys_membership`);
    await db.query(`ALTER TABLE runtime_runs DROP COLUMN started_by_kind, DROP COLUMN started_by_id`);
    await db.query(`ALTER TABLE idempotency_keys DROP COLUMN made_by`);

    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'a@example.com', 'Ada', now(), now()), ($2, 'b@example.com', 'Bo', now(), now())`,
      [ada, bo],
    );
    await insertPersonalOrgs(db, { id: adaHome, userId: ada, name: 'Ada' });
    await db.query(
      `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, 'Team', false, now(), now())`,
      [team],
    );
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'owner', now())`,
      [team, ada],
    );
    await insertApiKey(db, ada, adaHome, { name: 'ada at home' });
    await insertApiKey(db, ada, team, { name: 'ada in the team' });
    await insertApiKey(db, bo, team, { name: 'bo live' });
    await insertApiKey(db, bo, team, { name: 'bo revoked' });
    await insertApiKey(db, bo, team, { name: 'bo expired' });
    await db.query(`UPDATE api_keys SET revoked_at = now() WHERE name = 'bo revoked'`);
    await db.query(`UPDATE api_keys SET expires_at = now() - interval '1 day' WHERE name = 'bo expired'`);
    await db.query(
      `INSERT INTO runtime_runs (id, run_id, user_id, plan_id) VALUES ('from before', 'from before', $1, 'p')`,
      [ada],
    );
    await db.query(
      `INSERT INTO idempotency_keys (id, user_id, idempotency_key, method, path, completed, created_at)
       VALUES (gen_random_uuid(), $1, 'from before', 'POST', '/api/runs', true, now())`,
      [ada],
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.all([db.end(), fresh.end()]);
  });

  it('deletes every key whose holder is no member of its workspace, names each live one alone in a warning, and a re-run changes and says nothing', async () => {
    const said = await migrate(databaseUrl);
    expect(said).toEqual([
      expect.stringMatching(
        new RegExp(
          `^080 deleted API key bo live \\(.+\\) of b@example\\.com: they are not a member of its workspace ${team}$`,
        ),
      ),
    ]);
    expect(await names()).toEqual(['ada at home', 'ada in the team']);

    expect(await migrate(databaseUrl)).toEqual([]);
    expect(await names()).toEqual(['ada at home', 'ada in the team']);
  });

  it('leaves the shape a new database has', async () => {
    expect((await db.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
  });

  it('holds a key to its holder’s membership from then on', async () => {
    await expect(insertApiKey(db, bo, team)).rejects.toThrow('api_keys_membership_fkey');
    await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [team, ada]);
    expect(await names()).toEqual(['ada at home']);
  });

  it('names nobody as the sender of an answer kept before it', async () => {
    const kept = await db.query(`SELECT made_by FROM idempotency_keys WHERE idempotency_key = 'from before'`);
    expect(kept.rows).toEqual([{ made_by: null }]);
  });

  it('keeps who started a run whole or empty, one of three kinds, and empty for a run from before', async () => {
    const before = await db.query(
      `SELECT started_by_kind, started_by_id FROM runtime_runs WHERE id = 'from before'`,
    );
    expect(before.rows).toEqual([{ started_by_kind: null, started_by_id: null }]);
    for (const kind of ['person', 'api_key', 'agent']) await run(kind, randomUUID());
    await run(null, null);
    for (const [kind, id] of [
      ['agent', null],
      [null, randomUUID()],
      ['session', randomUUID()],
    ] as const) {
      await expect(run(kind, id)).rejects.toThrow('runtime_runs_started_by_check');
    }
  });
});

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { seedDefaultEnvironments } from '../src/environments/default-environments';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M084_FILE = '084_trigger_waiting_events.sql';
const M084 = readFileSync(join(__dirname, '..', 'db', 'migrations', M084_FILE), 'utf8');

/** What of the table a fresh database and an upgraded one must have alike. */
const SHAPE = `
  SELECT 'column ' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '-') || ' ' || is_identity AS what
    FROM information_schema.columns WHERE table_name = 'trigger_waiting_events'
  UNION ALL SELECT 'constraint ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'trigger_waiting_events'::regclass
  UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE tablename = 'trigger_waiting_events'
  ORDER BY 1`;

describe('migration 084: what an app sent waits for room in a table of its own (scratch DB)', () => {
  let db: Client;
  const [org, workflow, connection] = [randomUUID(), randomUUID(), randomUUID()];
  const shape = async (): Promise<string[]> =>
    (await db.query<{ what: string }>(SHAPE)).rows.map((row) => row.what);
  const canaryPasses = async (): Promise<boolean> =>
    ((await db.query(CANARIES.find((c) => c.migration === M084_FILE)!.probe)).rowCount ?? 0) > 0;

  /** An event waiting for a trigger of its own, answering that trigger's id. */
  const waiting = async (event: string): Promise<string> => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO runtime_trigger_activations
              (id, workflow_id, environment_id, trigger_node_id, kind, trigger_type, connection_id, props, paused, created_at, updated_at)
       SELECT gen_random_uuid(), $1, id, $4, 'composio_subscription', 'acmecrm.new_deal', $2, '{}', false, now(), now()
         FROM environments WHERE org_id = $3 AND name = 'production' RETURNING id`,
      [workflow, connection, org, randomUUID()],
    );
    await db.query(
      `INSERT INTO trigger_waiting_events (run_id, activation_id, connection_id, event, bytes) VALUES ($1, $2, $3, CAST($4 AS json), $5)`,
      [randomUUID(), rows[0]!.id, connection, event, Buffer.byteLength(event)],
    );
    return rows[0]!.id;
  };
  const kept = async (): Promise<Array<{ seq: string; event: string }>> =>
    (await db.query(`SELECT seq, event::text FROM trigger_waiting_events ORDER BY seq`)).rows;

  beforeAll(async () => {
    db = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await db.connect();
    await db.query(
      `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, 'o', false, now(), now())`,
      [org],
    );
    await seedDefaultEnvironments(db, org);
    await db.query(`INSERT INTO workflows (id, name, org_id) VALUES ($1, 'w', $2)`, [workflow, org]);
    await db.query(
      `WITH who AS (INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
                    VALUES (gen_random_uuid(), 'waits@e2e.local', 'W', true, now(), now()) RETURNING id)
       INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id)
       SELECT $1, id, 'acmecrm', 'managed', 'x', now(), 'active', $2 FROM who`,
      [connection, org],
    );
  });
  afterAll(() => db.end());

  it('gives an upgraded database the table a fresh one has, its canary red until then, and changes nothing the second time', async () => {
    const fresh = await shape();
    expect(fresh.length).toBeGreaterThan(12);
    await db.query(`DROP TABLE trigger_waiting_events`);
    expect(await canaryPasses()).toBe(false);
    await db.query(M084);
    expect(await shape()).toEqual(fresh);
    expect(await canaryPasses()).toBe(true);

    await waiting('{"n":1}');
    const before = await kept();
    await db.query(M084);
    expect(await shape()).toEqual(fresh);
    expect(await kept()).toEqual(before);
  });

  it('keeps an event letter for letter, a NUL and half an emoji included, in the order they came, and deletes it with its trigger and with its connection', async () => {
    const odd = String.raw`{"text": "a\u0000b\ud83d", "text": 2}`;
    const trigger = await waiting(odd);
    const last = await waiting('{"n":3}');
    const events = await kept();
    expect(events.slice(-2).map((row) => row.event)).toEqual([odd, '{"n":3}']);

    await db.query(`DELETE FROM runtime_trigger_activations WHERE id = $1`, [trigger]);
    expect(await kept()).toEqual(events.filter((row) => row.event !== odd));
    await db.query(`UPDATE runtime_trigger_activations SET connection_id = NULL WHERE id = $1`, [last]);
    await db.query(`DELETE FROM connections WHERE id = $1`, [connection]);
    expect(await kept()).toEqual([]);
  });
});

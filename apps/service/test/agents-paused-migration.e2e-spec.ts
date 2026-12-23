import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const MIGRATION = readFileSync(join(__dirname, '../db/migrations/085_agents_paused.sql'), 'utf8');

const SHAPE = `
  SELECT (SELECT json_agg(json_build_array(c.conname, pg_get_constraintdef(c.oid)) ORDER BY c.conname) FROM pg_constraint c
           WHERE c.conrelid = 'organizations'::regclass) AS constraints,
         (SELECT json_agg(json_build_array(a.column_name, a.data_type, a.is_nullable, a.column_default) ORDER BY a.column_name)
            FROM information_schema.columns a WHERE a.table_name = 'organizations') AS columns`;

/** 085 on a database as the release before it left it. Scratch DBs. */
describe('migration 085: a shared workspace’s agents can be turned off (scratch DBs)', () => {
  let databaseUrl = '';
  let db: Client;
  let fresh: Client;
  const team = randomUUID();

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([db.connect(), fresh.connect()]);
    await db.query('ALTER TABLE organizations DROP COLUMN agents_paused');
    await db.query(`INSERT INTO organizations (id, name, is_personal) VALUES ($1, 'Team', false)`, [team]);
  }, 60_000);

  afterAll(async () => {
    await Promise.all([db.end(), fresh.end()]);
  });

  it('leaves the shape of a fresh database, and every workspace’s agents on', async () => {
    await db.query(MIGRATION);
    expect((await db.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    const { rows } = await db.query(`SELECT agents_paused FROM organizations WHERE id = $1`, [team]);
    expect(rows).toEqual([{ agents_paused: false }]);
  });

  it('keeps what an owner chose when it runs again, waiting for no one', async () => {
    await db.query(`UPDATE organizations SET agents_paused = true WHERE id = $1`, [team]);
    await db.query(`SET lock_timeout = '1s'`);
    const reader = new Client({ connectionString: databaseUrl });
    await reader.connect();
    await reader.query('BEGIN');
    await reader.query('SELECT 1 FROM organizations');
    await db.query(MIGRATION);
    await reader.query('ROLLBACK');
    await reader.end();
    const { rows } = await db.query(`SELECT agents_paused FROM organizations WHERE id = $1`, [team]);
    expect(rows).toEqual([{ agents_paused: true }]);
  });
});

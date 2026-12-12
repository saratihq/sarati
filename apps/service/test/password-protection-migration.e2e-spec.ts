import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M056 = readFileSync(join(__dirname, '..', 'db', 'migrations', '056_password_protection.sql'), 'utf8');

const COLUMNS = `SELECT table_name, column_name, data_type, is_nullable, column_default
                   FROM information_schema.columns
                  WHERE table_name = 'sign_in_failures' OR (table_name = 'users' AND column_name = 'password_checked_at')
                     OR (table_name = 'email_challenges' AND column_name = 'requester')
                  ORDER BY table_name, column_name`;
const CONSTRAINTS = `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
                      WHERE conrelid = 'public.sign_in_failures'::regclass ORDER BY conname`;
const INDEXES = `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'sign_in_failures' ORDER BY indexname`;

describe('migration 056: failure counts per address, when a password was last checked, and the network a code was asked from (scratch DB)', () => {
  let upgraded: Client;
  let fresh: Client;

  beforeAll(async () => {
    upgraded = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), fresh.connect()]);
    await upgraded.query(`DROP TABLE sign_in_failures`);
    await upgraded.query(`ALTER TABLE users DROP COLUMN password_checked_at`);
    await upgraded.query(`ALTER TABLE email_challenges DROP COLUMN requester`);
  }, 30_000);

  afterAll(async () => {
    await Promise.all([upgraded.end(), fresh.end()]);
  });

  it('builds what a fresh database has, and run again changes nothing', async () => {
    await upgraded.query(M056);
    await upgraded.query(M056);

    expect((await upgraded.query(COLUMNS)).rows).toEqual((await fresh.query(COLUMNS)).rows);
    expect((await upgraded.query(COLUMNS)).rows).toHaveLength(7);
    expect((await upgraded.query(CONSTRAINTS)).rows).toEqual((await fresh.query(CONSTRAINTS)).rows);
    expect((await upgraded.query(INDEXES)).rows).toEqual((await fresh.query(INDEXES)).rows);
  });

  it('holds a 32-byte key and at least one failure per row, and no address', async () => {
    const row = (key: Buffer, failures: number) =>
      upgraded.query(
        `INSERT INTO sign_in_failures (key_hash, failures, window_started_at) VALUES ($1, $2, now())`,
        [key, failures],
      );
    await expect(row(Buffer.alloc(31), 1)).rejects.toThrow(/sign_in_failures_key_check/);
    await expect(row(Buffer.alloc(32), 0)).rejects.toThrow(/sign_in_failures_failures_check/);
    await row(Buffer.alloc(32), 1);
    await expect(row(Buffer.alloc(32), 1)).rejects.toThrow(/sign_in_failures_pkey/);
  });
});

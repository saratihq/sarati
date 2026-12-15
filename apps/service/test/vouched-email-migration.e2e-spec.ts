import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M063_FILE = '063_email_vouched.sql';
const M063 = readFileSync(join(__dirname, '..', 'db', 'migrations', M063_FILE), 'utf8');

const SHAPE = `SELECT json_build_object(
   'columns', (SELECT json_agg(json_build_array(column_name, data_type, is_nullable, column_default) ORDER BY column_name)
                 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users'),
   'indexes', (SELECT json_agg(indexdef ORDER BY indexname) FROM pg_indexes
                WHERE schemaname = 'public' AND tablename = 'users')) AS shape`;

describe('migration 063: an address an invite only vouched for, one live account to it (scratch DB)', () => {
  let upgraded: Client;
  let writer: Client;
  let fresh: Client;
  const [confirmed, vouched, overruled, marked] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

  const probed = async (db: Client): Promise<boolean> =>
    ((await db.query(CANARIES.find((c) => c.migration === M063_FILE)!.probe)).rowCount ?? 0) > 0;
  const standing = async (db: Client) =>
    (
      await db.query(
        `SELECT id, email_verified, email_vouched FROM users WHERE id = ANY($1::uuid[]) ORDER BY email`,
        [[confirmed, vouched, overruled, marked]],
      )
    ).rows;

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    upgraded = new Client({ connectionString: url });
    writer = new Client({ connectionString: url });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), writer.connect(), fresh.connect()]);
    await upgraded.query(`DROP INDEX ix_users_vouched_email`);
    await upgraded.query(`ALTER TABLE users DROP COLUMN email_vouched`);
    await upgraded.query(
      `INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
       VALUES ($1, 'a-confirmed@e2e.local', 'Confirmed', true, now(), now()),
              ($2, 'b-vouched@e2e.local', 'Vouched', false, now(), now()),
              ($3, 'c-overruled@e2e.local', 'Overruled', false, now(), now()),
              ($4, 'd-marked@e2e.local', 'Marked', false, now(), now())`,
      [confirmed, vouched, overruled, marked],
    );
  }, 30_000);

  afterAll(async () => {
    await writer.query('ROLLBACK').catch(() => undefined);
    await Promise.all([upgraded.end(), writer.end(), fresh.end()]);
  });

  it('adds email_vouched and its index in schema public as a fresh database has them, ends a vouch beside a confirmation or on a tombstone, and run again changes nothing and waits on no writer; the 063 canary finds the column and the index', async () => {
    expect(await probed(upgraded)).toBe(false);
    await upgraded.query(M063);
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    expect([await probed(upgraded), await probed(fresh)]).toEqual([true, true]);
    expect(await standing(upgraded)).toEqual([
      { id: confirmed, email_verified: true, email_vouched: false },
      { id: vouched, email_verified: false, email_vouched: false },
      { id: overruled, email_verified: false, email_vouched: false },
      { id: marked, email_verified: false, email_vouched: false },
    ]);

    await upgraded.query(`UPDATE users SET email_vouched = true WHERE id = ANY($1::uuid[])`, [
      [vouched, overruled, marked],
    ]);
    await upgraded.query(`UPDATE users SET email_verified = true WHERE id = $1`, [overruled]);
    await upgraded.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [marked]);
    await upgraded.query(M063);
    expect(await standing(upgraded)).toEqual([
      { id: confirmed, email_verified: true, email_vouched: false },
      { id: vouched, email_verified: false, email_vouched: true },
      { id: overruled, email_verified: true, email_vouched: false },
      { id: marked, email_verified: false, email_vouched: false },
    ]);

    await writer.query('BEGIN');
    await writer.query(`UPDATE users SET name = 'Writing' WHERE id = $1`, [vouched]);
    await writer.query(`LOCK TABLE users IN ROW EXCLUSIVE MODE`);
    await upgraded.query(`SET lock_timeout = '2s'`);
    try {
      await upgraded.query(M063);
    } finally {
      await upgraded.query(`RESET lock_timeout`);
      await writer.query('ROLLBACK');
    }
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    expect(await standing(upgraded)).toEqual([
      { id: confirmed, email_verified: true, email_vouched: false },
      { id: vouched, email_verified: false, email_vouched: true },
      { id: overruled, email_verified: true, email_vouched: false },
      { id: marked, email_verified: false, email_vouched: false },
    ]);
    await expect(
      upgraded.query(
        `INSERT INTO users (id, email, name, email_verified, email_vouched, created_at, updated_at)
         VALUES (gen_random_uuid(), 'B-Vouched@e2e.local', 'Again', false, true, now(), now())`,
      ),
    ).rejects.toThrow(/ix_users_vouched_email/);

    await upgraded.query(`DROP INDEX ix_users_vouched_email`);
    expect(await probed(upgraded)).toBe(false);
    await upgraded.query(M063);
    expect(await probed(upgraded)).toBe(true);
  });
});

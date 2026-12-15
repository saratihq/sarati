import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M062 = readFileSync(join(__dirname, '..', 'db', 'migrations', '062_held_addresses.sql'), 'utf8');

const SHAPE = `SELECT json_build_object(
   'columns', (SELECT json_agg(json_build_array(column_name, data_type, character_maximum_length, is_nullable, column_default)
                                ORDER BY ordinal_position)
                 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'held_addresses'),
   'constraints', (SELECT json_agg(json_build_array(conname, pg_get_constraintdef(oid)) ORDER BY conname)
                     FROM pg_constraint WHERE conrelid = to_regclass('public.held_addresses')),
   'indexes', (SELECT json_agg(indexdef ORDER BY indexname) FROM pg_indexes
                WHERE schemaname = 'public' AND tablename = 'held_addresses')) AS shape`;

describe('migration 062: a row each time a live account stops holding a confirmed address (scratch DB)', () => {
  let upgraded: Client;
  let writer: Client;
  let fresh: Client;
  const user = randomUUID();

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    upgraded = new Client({ connectionString: url });
    writer = new Client({ connectionString: url });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), writer.connect(), fresh.connect()]);
    await upgraded.query(`DROP TABLE held_addresses`);
    await upgraded.query(
      `INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
       VALUES ($1, 'left@e2e.local', 'Left', true, now(), now())`,
      [user],
    );
  }, 30_000);

  afterAll(async () => {
    await writer.query('ROLLBACK').catch(() => undefined);
    await Promise.all([upgraded.end(), writer.end(), fresh.end()]);
  });

  it('adds held_addresses as a fresh database has it, and run again changes nothing and waits on no writer', async () => {
    await upgraded.query(M062);
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    await upgraded.query(
      `INSERT INTO held_addresses (id, user_id, email, held_until) VALUES (gen_random_uuid(), $1, 'old@e2e.local', now())`,
      [user],
    );

    await writer.query('BEGIN');
    await writer.query(
      `INSERT INTO held_addresses (id, user_id, email, held_until) VALUES (gen_random_uuid(), $1, 'other@e2e.local', now())`,
      [user],
    );
    await upgraded.query(`SET lock_timeout = '2s'`);
    try {
      await upgraded.query(M062);
    } finally {
      await upgraded.query(`RESET lock_timeout`);
      await writer.query('ROLLBACK');
    }

    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    expect((await upgraded.query(`SELECT user_id, email FROM held_addresses`)).rows).toEqual([
      { user_id: user, email: 'old@e2e.local' },
    ]);
    await expect(
      upgraded.query(
        `INSERT INTO held_addresses (id, user_id, email, held_until) VALUES (gen_random_uuid(), $1, 'Shouted@e2e.local', now())`,
        [user],
      ),
    ).rejects.toThrow(/held_addresses_email_check/);
    await expect(
      upgraded.query(
        `INSERT INTO held_addresses (id, user_id, email, held_from, held_until)
         VALUES (gen_random_uuid(), $1, 'ended@e2e.local', now(), now() - interval '1 millisecond')`,
        [user],
      ),
    ).rejects.toThrow(/held_addresses_span_check/);
  });
});

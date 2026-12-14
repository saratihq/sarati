import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M061 = readFileSync(join(__dirname, '..', 'db', 'migrations', '061_email_held_at_mark.sql'), 'utf8');

const COLUMN = `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email_held_at_mark'`;

describe('migration 061: whether a deletion mark found the account’s address confirmed, unknown for a mark before it (scratch DB)', () => {
  let upgraded: Client;
  let writer: Client;
  let fresh: Client;
  const marked = randomUUID();
  const live = randomUUID();

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    upgraded = new Client({ connectionString: url });
    writer = new Client({ connectionString: url });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), writer.connect(), fresh.connect()]);
    await upgraded.query(`ALTER TABLE users DROP COLUMN email_held_at_mark`);
    await upgraded.query(
      `INSERT INTO users (id, email, name, email_verified, deleted_at, created_at, updated_at)
       VALUES ($1, 'marked@e2e.local', 'Deleted user', false, now(), NULL, now()),
              ($2, 'live@e2e.local', 'Live', true, NULL, now(), now())`,
      [marked, live],
    );
  }, 30_000);

  afterAll(async () => {
    await writer.query('ROLLBACK').catch(() => undefined);
    await Promise.all([upgraded.end(), writer.end(), fresh.end()]);
  });

  it('adds the column a fresh database has, unset for a tombstone an earlier version marked, and run again changes nothing and waits on no writer', async () => {
    await upgraded.query(M061);
    const held = async () =>
      (
        await upgraded.query(
          `SELECT id, email_held_at_mark FROM users WHERE id = ANY($1::uuid[]) ORDER BY email`,
          [[marked, live]],
        )
      ).rows;
    expect(await held()).toEqual([
      { id: live, email_held_at_mark: null },
      { id: marked, email_held_at_mark: null },
    ]);

    await upgraded.query(`UPDATE users SET email_held_at_mark = false WHERE id = $1`, [marked]);
    await writer.query('BEGIN');
    await writer.query(`UPDATE users SET name = name WHERE false`);
    await upgraded.query(`SET lock_timeout = '2s'`);
    try {
      await upgraded.query(M061);
    } finally {
      await upgraded.query(`RESET lock_timeout`);
      await writer.query('ROLLBACK');
    }

    expect(await held()).toEqual([
      { id: live, email_held_at_mark: null },
      { id: marked, email_held_at_mark: false },
    ]);
    expect((await upgraded.query(COLUMN)).rows).toEqual((await fresh.query(COLUMN)).rows);
    expect((await upgraded.query(COLUMN)).rows).toEqual([
      { column_name: 'email_held_at_mark', data_type: 'boolean', is_nullable: 'YES', column_default: null },
    ]);
  });
});

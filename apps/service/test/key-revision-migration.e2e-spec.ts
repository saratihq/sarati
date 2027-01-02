import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M090 = readFileSync(join(__dirname, '..', 'db', 'migrations', '090_key_revision.sql'), 'utf8');

describe('migration 090: how often a pasted key was replaced (scratch DB)', () => {
  let db: Client;
  let url: string;

  beforeAll(async () => {
    url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    await db.query('ALTER TABLE connections DROP COLUMN key_revision, DROP COLUMN account_revision');
    await db.query('ALTER TABLE runtime_trigger_activations DROP COLUMN key_revision');
    await db.query('ALTER TABLE trigger_retired_webhooks DROP COLUMN refused_key_revision');
  }, 30_000);

  afterAll(async () => {
    await db.end();
  });

  it('starts every connection and trigger at 0, and a re-run keeps what was counted and waits on no writer', async () => {
    const [user, connection] = [randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, $2, 'n', now(), now())`,
      [user, `${user}@e2e.local`],
    );
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status)
       VALUES ($1, $2, 'github', 'token', 'x', now(), 'active')`,
      [connection, user],
    );
    await db.query(M090);
    const columns = await db.query(
      `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name LIKE '%\\_revision' ORDER BY table_name, column_name`,
    );
    const counted = { data_type: 'integer', is_nullable: 'NO', column_default: '0' };
    expect(columns.rows).toEqual([
      { table_name: 'connections', column_name: 'account_revision', ...counted },
      { table_name: 'connections', column_name: 'key_revision', ...counted },
      { table_name: 'runtime_trigger_activations', column_name: 'key_revision', ...counted },
      {
        table_name: 'trigger_retired_webhooks',
        column_name: 'refused_key_revision',
        data_type: 'integer',
        is_nullable: 'YES',
        column_default: null,
      },
    ]);
    const revision = async (): Promise<unknown> =>
      (await db.query(`SELECT key_revision FROM connections WHERE id = $1`, [connection])).rows[0];
    expect(await revision()).toEqual({ key_revision: 0 });

    await db.query('BEGIN');
    await db.query(`UPDATE connections SET key_revision = 3 WHERE id = $1`, [connection]);
    const second = new Client({ connectionString: url });
    await second.connect();
    await second.query(`SET lock_timeout = '2s'`);
    await second.query(M090);
    await second.end();
    await db.query('COMMIT');
    expect(await revision()).toEqual({ key_revision: 3 });
  });
});

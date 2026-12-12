import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M052 = readFileSync(join(__dirname, '..', 'db', 'migrations', '052_account_tombstone.sql'), 'utf8');

const SHAPE = `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
                WHERE (table_name, column_name) IN (('users', 'deleted_at'), ('users', 'former_emails'), ('workflow_versions', 'author_id'))
                ORDER BY table_name, column_name`;
const INDEXES = `SELECT indexdef FROM pg_indexes
                  WHERE indexname IN ('ix_users_deleted', 'ix_workflow_versions_author_id') ORDER BY indexname`;
const FKEY = `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'workflow_versions_author_id_fkey'`;

describe('migration 052: a tombstone column and a version author by id, backfilled once (scratch DB)', () => {
  let upgraded: Client;
  let writer: Client;
  let fresh: Client;
  const ada = randomUUID();
  const bob = randomUUID();
  const otherBob = randomUUID();
  const org = randomUUID();
  const wf = randomUUID();

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    upgraded = new Client({ connectionString: url });
    writer = new Client({ connectionString: url });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), writer.connect(), fresh.connect()]);
    await upgraded.query(`DROP INDEX ix_users_deleted, ix_workflow_versions_author_id`);
    await upgraded.query(`ALTER TABLE users DROP COLUMN deleted_at, DROP COLUMN former_emails`);
    await upgraded.query(`ALTER TABLE workflow_versions DROP COLUMN author_id`);

    await upgraded.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'ada@e2e.local', 'Ada', now(), now()), ($2, 'bob@e2e.local', 'Bob', now(), now()),
              ($3, 'bob2@e2e.local', 'Bob', now(), now())`,
      [ada, bob, otherBob],
    );
    await upgraded.query(
      `INSERT INTO organizations (id, name, created_at, updated_at) VALUES ($1, 'Team', now(), now())`,
      [org],
    );
    for (const user of [ada, bob, otherBob]) {
      await upgraded.query(
        `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'member', now())`,
        [org, user],
      );
    }
    await upgraded.query(`INSERT INTO workflows (id, name, org_id) VALUES ($1, 'flow', $2)`, [wf, org]);
    for (const [n, author] of [
      [1, 'Ada'],
      [2, 'Bob'],
      [3, 'Zed'],
    ] as const) {
      await upgraded.query(
        `INSERT INTO workflow_versions (id, workflow_id, version_number, workflow_json, author) VALUES (gen_random_uuid(), $1, $2, '{}', $3)`,
        [wf, n, author],
      );
    }
  }, 30_000);

  afterAll(async () => {
    await writer.query('ROLLBACK').catch(() => undefined);
    await Promise.all([upgraded.end(), writer.end(), fresh.end()]);
  });

  const authors = async (): Promise<Array<{ author: string; author_id: string | null }>> =>
    (
      await upgraded.query<{ author: string; author_id: string | null }>(
        `SELECT author, author_id FROM workflow_versions WHERE workflow_id = $1 ORDER BY version_number`,
        [wf],
      )
    ).rows;

  it('matches each author to the one member with that name, leaves an ambiguous and an unknown one unset, and run again changes no row and waits on no writer', async () => {
    await upgraded.query(M052);
    expect(await authors()).toEqual([
      { author: 'Ada', author_id: ada },
      { author: 'Bob', author_id: null },
      { author: 'Zed', author_id: null },
    ]);

    await upgraded.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [org, otherBob]);
    await writer.query('BEGIN');
    await writer.query(`UPDATE users SET name = name WHERE false`);
    await writer.query(`UPDATE workflow_versions SET author = author WHERE false`);
    await upgraded.query(`SET lock_timeout = '2s'`);
    try {
      await upgraded.query(M052);
    } finally {
      await upgraded.query(`RESET lock_timeout`);
      await writer.query('ROLLBACK');
    }

    expect(await authors()).toEqual([
      { author: 'Ada', author_id: ada },
      { author: 'Bob', author_id: null },
      { author: 'Zed', author_id: null },
    ]);
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    expect((await upgraded.query(SHAPE)).rows).toHaveLength(3);
    expect((await upgraded.query(INDEXES)).rows).toEqual((await fresh.query(INDEXES)).rows);
    expect((await upgraded.query(FKEY)).rows).toEqual((await fresh.query(FKEY)).rows);
  });
});

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M064_FILE = '064_api_key_idempotency.sql';
const M064 = readFileSync(join(__dirname, '..', 'db', 'migrations', M064_FILE), 'utf8');

const SHAPE = `SELECT json_build_object(
   'columns', (SELECT json_agg(json_build_array(column_name, data_type, character_maximum_length, is_nullable, column_default)
                                ORDER BY ordinal_position)
                 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'api_keys'),
   'indexes', (SELECT json_agg(indexdef ORDER BY indexname) FROM pg_indexes
                WHERE schemaname = 'public' AND tablename = 'api_keys')) AS shape`;

describe('migration 064: an API key keeps the Idempotency-Key its create carried, one key to each per user (scratch DB)', () => {
  let upgraded: Client;
  let writer: Client;
  let fresh: Client;
  const [ada, bo] = [randomUUID(), randomUUID()];
  const [adaHome, boHome] = [randomUUID(), randomUUID()];

  const probed = async (db: Client): Promise<boolean> =>
    ((await db.query(CANARIES.find((c) => c.migration === M064_FILE)!.probe)).rowCount ?? 0) > 0;
  const insertKey = (user: string, org: string, name: string, hash: string | null): Promise<unknown> =>
    upgraded.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, idempotency_key_hash, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, md5(random()::text), 'ork_abcdefgh', '["workflow:read"]', $4, now())`,
      [user, org, name, hash],
    );

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    upgraded = new Client({ connectionString: url });
    writer = new Client({ connectionString: url });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), writer.connect(), fresh.connect()]);
    await upgraded.query(`DROP INDEX uq_api_keys_user_idempotency_key`);
    await upgraded.query(`ALTER TABLE api_keys DROP COLUMN idempotency_key_hash`);
    await upgraded.query(
      `INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
       VALUES ($1, 'ada-064@e2e.local', 'Ada', true, now(), now()), ($2, 'bo-064@e2e.local', 'Bo', true, now(), now())`,
      [ada, bo],
    );
    await insertPersonalOrgs(
      upgraded,
      { id: adaHome, userId: ada, name: 'Ada' },
      { id: boHome, userId: bo, name: 'Bo' },
    );
    await upgraded.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'From before', md5(random()::text), 'ork_abcdefgh', '["workflow:read"]', now())`,
      [ada, adaHome],
    );
  }, 30_000);

  afterAll(async () => {
    await writer.query('ROLLBACK').catch(() => undefined);
    await Promise.all([upgraded.end(), writer.end(), fresh.end()]);
  });

  it('adds idempotency_key_hash and its index as a fresh database has them, backfilling nothing, and run again changes nothing and waits on no writer; the 064 canary finds both', async () => {
    expect(await probed(upgraded)).toBe(false);
    await upgraded.query(M064);
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    expect([await probed(upgraded), await probed(fresh)]).toEqual([true, true]);
    expect((await upgraded.query(`SELECT name, idempotency_key_hash FROM api_keys`)).rows).toEqual([
      { name: 'From before', idempotency_key_hash: null },
    ]);

    await writer.query('BEGIN');
    await writer.query(`UPDATE api_keys SET name = 'Writing' WHERE user_id = $1`, [ada]);
    await upgraded.query(`SET lock_timeout = '2s'`);
    try {
      await upgraded.query(M064);
    } finally {
      await upgraded.query(`RESET lock_timeout`);
      await writer.query('ROLLBACK');
    }
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);

    await insertKey(ada, adaHome, 'Made by it', 'a'.repeat(64));
    await insertKey(ada, adaHome, 'No key sent', null);
    await insertKey(ada, adaHome, 'No key sent', null);
    await insertKey(bo, boHome, 'Same key, another account', 'a'.repeat(64));
    await expect(insertKey(ada, adaHome, 'Made again', 'a'.repeat(64))).rejects.toThrow(
      /uq_api_keys_user_idempotency_key/,
    );

    await upgraded.query(`DROP INDEX uq_api_keys_user_idempotency_key`);
    expect(await probed(upgraded)).toBe(false);
    await upgraded.query(M064);
    expect(await probed(upgraded)).toBe(true);
  });
});

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M060_FILE = '060_two_step.sql';
const M060 = readFileSync(join(__dirname, '..', 'db', 'migrations', M060_FILE), 'utf8');

const TABLES = `('auth_sessions', 'user_totp', 'user_backup_codes')`;
const COLUMNS = `SELECT table_name, column_name, data_type, character_maximum_length, is_nullable, column_default
                   FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ${TABLES}
                  ORDER BY table_name, column_name`;
const CONSTRAINTS = `SELECT conrelid::regclass::text AS on, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
                      WHERE conrelid::regclass::text IN ${TABLES} ORDER BY 1, 2`;
const INDEXES = `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename IN ${TABLES} ORDER BY 1, 2`;

describe('migration 060: an authenticator and backup codes per account, and a session that waits for its second factor (scratch DB)', () => {
  let upgraded: Client;
  let fresh: Client;
  const ada = randomUUID();
  const before = randomUUID();

  const probed = async (db: Client): Promise<boolean> =>
    ((await db.query(CANARIES.find((c) => c.migration === M060_FILE)!.probe)).rowCount ?? 0) > 0;

  const session = (db: Client, state: string | null, extra: Record<string, string | null> = {}) => {
    const columns = ['id', 'user_id', 'method', 'refresh_hash', 'authenticated_at', 'expires_at'];
    const values = [
      'gen_random_uuid()',
      '$1',
      "'password'",
      "repeat('0', 64)",
      'now()',
      "now() + interval '7 days'",
    ];
    const params: unknown[] = [ada];
    for (const [column, value] of Object.entries({ ...(state === null ? {} : { state }), ...extra })) {
      params.push(value);
      columns.push(column);
      values.push(`$${params.length}`);
    }
    return db.query<{ state: string }>(
      `INSERT INTO auth_sessions (${columns.join(', ')}) VALUES (${values.join(', ')}) RETURNING state`,
      params,
    );
  };

  beforeAll(async () => {
    upgraded = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), fresh.connect()]);
    await upgraded.query(`DROP TABLE user_backup_codes`);
    await upgraded.query(`DROP TABLE user_totp`);
    await upgraded.query(
      `ALTER TABLE auth_sessions DROP COLUMN state, DROP COLUMN second_factor_hash, DROP COLUMN second_factor_attempts,
                                 DROP COLUMN pending_invite, DROP COLUMN pending_address`,
    );
    for (const db of [upgraded, fresh]) {
      await db.query(
        `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'ada@e2e.local', 'Ada', now(), now())`,
        [ada],
      );
    }
    await upgraded.query(
      `INSERT INTO auth_sessions (id, user_id, method, refresh_hash, authenticated_at, expires_at)
       VALUES ($1, $2, 'password', repeat('0', 64), now(), now() + interval '7 days')`,
      [before, ada],
    );
  }, 30_000);

  afterAll(async () => {
    await Promise.all([upgraded.end(), fresh.end()]);
  });

  it('builds what a fresh database has, keeps a session already open active, and run again changes nothing', async () => {
    expect(await probed(upgraded)).toBe(false);

    await upgraded.query(M060);
    await upgraded.query(M060);
    const built = [(await fresh.query(COLUMNS)).rows, (await fresh.query(CONSTRAINTS)).rows];
    await fresh.query(M060);
    expect([(await fresh.query(COLUMNS)).rows, (await fresh.query(CONSTRAINTS)).rows]).toEqual(built);

    expect((await upgraded.query(COLUMNS)).rows).toEqual((await fresh.query(COLUMNS)).rows);
    expect((await upgraded.query(CONSTRAINTS)).rows).toEqual((await fresh.query(CONSTRAINTS)).rows);
    expect((await upgraded.query(INDEXES)).rows).toEqual((await fresh.query(INDEXES)).rows);
    expect(
      (
        await upgraded.query(`SELECT state, second_factor_attempts FROM auth_sessions WHERE id = $1`, [
          before,
        ])
      ).rows,
    ).toEqual([{ state: 'active', second_factor_attempts: 0 }]);
    expect(await probed(upgraded)).toBe(true);
    expect(await probed(fresh)).toBe(true);
  });

  it.each([
    ['upgraded', () => upgraded],
    ['fresh', () => fresh],
  ])(
    'on a %s database, gives a session an earlier release opens a state this build never accepts, and refuses one whose state and step disagree',
    async (_label, db) => {
      expect((await session(db(), null)).rows).toEqual([{ state: 'earlier_release' }]);
      expect((await session(db(), 'active')).rows).toEqual([{ state: 'active' }]);
      expect(
        (await session(db(), 'pending_second_factor', { second_factor_hash: 'f'.repeat(64) })).rows,
      ).toEqual([{ state: 'pending_second_factor' }]);
      await expect(session(db(), 'trusted')).rejects.toThrow(/auth_sessions_state_check/);
      await expect(session(db(), 'pending_second_factor')).rejects.toThrow(
        /auth_sessions_second_factor_check/,
      );
      await expect(session(db(), 'active', { second_factor_hash: 'f'.repeat(64) })).rejects.toThrow(
        /auth_sessions_second_factor_check/,
      );
      await expect(session(db(), 'active', { pending_invite: 'invite' })).rejects.toThrow(
        /auth_sessions_pending_carry_check/,
      );
      await expect(session(db(), 'active', { pending_address: 'ada@e2e.local' })).rejects.toThrow(
        /auth_sessions_pending_carry_check/,
      );
      await expect(
        session(db(), 'pending_second_factor', {
          second_factor_hash: 'f'.repeat(64),
          second_factor_attempts: '-1',
        }),
      ).rejects.toThrow(/auth_sessions_second_factor_attempts_check/);
    },
  );

  it('holds backup codes only beside an authenticator, which takes them with it', async () => {
    const code = (hash: string) =>
      fresh.query(
        `INSERT INTO user_backup_codes (id, user_id, code_hash) VALUES (gen_random_uuid(), $1, $2)`,
        [ada, hash],
      );
    await expect(code('a'.repeat(64))).rejects.toThrow(/user_backup_codes_user_id_fkey/);
    await fresh.query(`INSERT INTO user_totp (user_id, secret_enc) VALUES ($1, 'sealed')`, [ada]);
    await expect(
      fresh.query(`UPDATE user_totp SET last_step = -1 WHERE user_id = $1`, [ada]),
    ).rejects.toThrow(/user_totp_last_step_check/);
    await code('a'.repeat(64));
    await expect(code('a'.repeat(64))).rejects.toThrow(/user_backup_codes_user_code_key/);
    await code('b'.repeat(64));

    await fresh.query(`DELETE FROM user_totp WHERE user_id = $1`, [ada]);
    expect((await fresh.query(`SELECT count(*)::int AS n FROM user_backup_codes`)).rows).toEqual([{ n: 0 }]);
  });

  it('keeps, for every answer shown once an earlier release kept for an Idempotency-Key, only the refusal its replay gets, leaving a failure, a request in flight and every other route as they were, and run again changes nothing', async () => {
    const capitalised = (path: string) =>
      path.replace(/\/(.)/g, (_, first: string) => `/${first.toUpperCase()}`);
    const answers = [
      '/api/api-keys',
      '/api/auth/session/reverify',
      '/api/auth/google/reverify/complete',
      '/api/auth/github/reverify/complete',
      '/api/auth/oidc/reverify/complete',
      '/api/account/two-step/totp',
      '/api/account/two-step/totp/confirm',
      '/api/account/two-step/backup-codes',
      '/api/account/password',
      '/api/account/sessions/revoke-others',
      '/api/auth/google/link',
      '/api/auth/github/link',
      '/api/auth/oidc/link',
    ]
      .flatMap((path) => [path, `${path}/`, path.toUpperCase(), `${capitalised(path)}/`])
      .map((path, i) => ({
        method: 'POST',
        path,
        status_code: 200,
        body: { key: `ork_secret_${i}`, token: `secret-token-${i}` },
        completed: true,
      }));
    const others = [
      {
        method: 'POST',
        path: '/api/api-keys',
        status_code: 403,
        body: { detail: 'Confirm it is you.', code: 'reauth_required' },
        completed: true,
      },
      { method: 'POST', path: '/api/account/two-step/totp', status_code: null, body: null, completed: false },
      { method: 'POST', path: '/api/orgs', status_code: 201, body: { id: 'org-1' }, completed: true },
      {
        method: 'DELETE',
        path: '/api/api-keys/key-1',
        status_code: 200,
        body: { status: 'revoked' },
        completed: true,
      },
      { method: 'POST', path: '/api/api-keys//', status_code: 201, body: { id: 'key-2' }, completed: true },
    ];
    // A database whose collation lowers "I" to "ı", as a Turkish one does.
    await upgraded.query(
      `ALTER TABLE idempotency_keys ALTER COLUMN path TYPE character varying(500) COLLATE "tr-x-icu"`,
    );

    for (const db of [fresh, upgraded]) {
      for (const [i, row] of [...answers, ...others].entries()) {
        await db.query(
          `INSERT INTO idempotency_keys (id, user_id, idempotency_key, method, path, status_code, response_body, completed, created_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6::json, $7, now())`,
          [
            ada,
            `kept-${i}`,
            row.method,
            row.path,
            row.status_code,
            row.body && JSON.stringify(row.body),
            row.completed,
          ],
        );
      }
      const kept = async () =>
        (
          await db.query(
            `SELECT method, path, status_code, response_body AS body, completed FROM idempotency_keys
              WHERE user_id = $1 AND idempotency_key LIKE 'kept-%' ORDER BY substring(idempotency_key FROM 6)::int`,
            [ada],
          )
        ).rows;

      await db.query(M060);
      const once = await kept();
      expect(once).toEqual([
        ...answers.map((row) => ({
          ...row,
          status_code: 409,
          body: expect.objectContaining({ code: 'answer_shown_once' }),
        })),
        ...others,
      ]);
      expect(JSON.stringify(once)).not.toMatch(/secret/);
      await db.query(M060);
      expect(await kept()).toEqual(once);
    }
  });
});

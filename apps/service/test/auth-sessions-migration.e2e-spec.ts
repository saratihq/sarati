import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M054 = readFileSync(join(__dirname, '..', 'db', 'migrations', '054_auth_sessions.sql'), 'utf8');
// 058 widens the reasons a session ends for, so an upgrade through 054 matches a fresh database once 058 runs after it.
const M058 = readFileSync(join(__dirname, '..', 'db', 'migrations', '058_sign_in_providers.sql'), 'utf8');
// 060 adds a session's state and its second-factor step, so an upgrade through 054 matches a fresh database once 060 runs after 058.
const M060 = readFileSync(join(__dirname, '..', 'db', 'migrations', '060_two_step.sql'), 'utf8');

const COLUMNS = `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
                  WHERE table_name = 'auth_sessions' OR (table_name, column_name) = ('oidc_login_states', 'session_id')
                  ORDER BY table_name, column_name`;
const CONSTRAINTS = `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
                      WHERE conrelid IN ('public.auth_sessions'::regclass, 'public.oidc_login_states'::regclass)
                      ORDER BY conname`;
const INDEXES = `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'auth_sessions' ORDER BY indexname`;

describe('migration 054: a table of sessions, and single sign-on states a re-verification binds to one (scratch DB)', () => {
  let upgraded: Client;
  let fresh: Client;
  const ada = randomUUID();

  beforeAll(async () => {
    upgraded = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), fresh.connect()]);
    await upgraded.query(`ALTER TABLE oidc_login_states DROP COLUMN session_id`);
    await upgraded.query(`DROP TABLE auth_sessions`);
    await upgraded.query(`ALTER TABLE oidc_login_states DROP CONSTRAINT oidc_login_states_purpose_check`);
    await upgraded.query(
      `ALTER TABLE oidc_login_states ADD CONSTRAINT oidc_login_states_purpose_check CHECK (purpose IN ('sign_in', 'link'))`,
    );
    await upgraded.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'ada@e2e.local', 'Ada', now(), now())`,
      [ada],
    );
    await upgraded.query(
      `INSERT INTO oidc_login_states (state_hash, nonce, code_verifier, binding_hash, purpose, user_id, expires_at)
       VALUES ('a', 'n', 'v', 'b', 'link', $1, now() + interval '10 minutes')`,
      [ada],
    );
  }, 30_000);

  afterAll(async () => {
    await Promise.all([upgraded.end(), fresh.end()]);
  });

  it('builds what a fresh database has, keeps a flow under way, and run again changes nothing', async () => {
    await upgraded.query(M054);
    await upgraded.query(M054);
    await upgraded.query(M058);
    await upgraded.query(M060);

    expect((await upgraded.query(COLUMNS)).rows).toEqual((await fresh.query(COLUMNS)).rows);
    expect((await upgraded.query(COLUMNS)).rows).toHaveLength(22);
    expect((await upgraded.query(CONSTRAINTS)).rows).toEqual((await fresh.query(CONSTRAINTS)).rows);
    expect((await upgraded.query(INDEXES)).rows).toEqual((await fresh.query(INDEXES)).rows);
    expect((await upgraded.query(`SELECT purpose, session_id FROM oidc_login_states`)).rows).toEqual([
      { purpose: 'link', session_id: null },
    ]);
  });

  it('refuses a re-verification state that names no session, and any other state that names one', async () => {
    const session = randomUUID();
    await upgraded.query(
      `INSERT INTO auth_sessions (id, user_id, method, refresh_hash, authenticated_at, expires_at)
       VALUES ($1, $2, 'password', repeat('0', 64), now(), now() + interval '7 days')`,
      [session, ada],
    );
    const insert = (purpose: string, sessionId: string | null) =>
      upgraded.query(
        `INSERT INTO oidc_login_states (state_hash, nonce, code_verifier, binding_hash, purpose, user_id, session_id, expires_at)
         VALUES ($1, 'n', 'v', 'b', $2, $3, $4, now() + interval '10 minutes')`,
        [randomUUID(), purpose, ada, sessionId],
      );
    await expect(insert('reverify', null)).rejects.toThrow(/oidc_login_states_session_check/);
    await expect(insert('link', session)).rejects.toThrow(/oidc_login_states_session_check/);
    await insert('reverify', session);

    await upgraded.query(`DELETE FROM auth_sessions WHERE id = $1`, [session]);
    expect(
      (await upgraded.query(`SELECT count(*)::int AS n FROM oidc_login_states WHERE purpose = 'reverify'`))
        .rows,
    ).toEqual([{ n: 0 }]);
  });

  it('refuses a session row whose method, issuer, end or previous secret do not agree', async () => {
    const row = (method: string, idp: string | null, revokedReason: string | null) =>
      upgraded.query(
        `INSERT INTO auth_sessions (id, user_id, method, idp, refresh_hash, authenticated_at, expires_at, revoked_at, revoked_reason)
         VALUES (gen_random_uuid(), $1, $2, $3, repeat('0', 64), now(), now() + interval '7 days',
                 CASE WHEN $4::text IS NULL THEN NULL ELSE now() END, $4)`,
        [ada, method, idp, revokedReason],
      );
    await expect(row('magic', null, null)).rejects.toThrow(/auth_sessions_method_check/);
    await expect(row('oidc', null, null)).rejects.toThrow(/auth_sessions_idp_check/);
    await expect(row('password', 'https://idp.example.com', null)).rejects.toThrow(/auth_sessions_idp_check/);
    await expect(row('password', null, 'because')).rejects.toThrow(/auth_sessions_revoked_reason_check/);
    await row('oidc', 'https://idp.example.com', 'refresh_reuse');
    await expect(
      upgraded.query(
        `INSERT INTO auth_sessions (id, user_id, method, refresh_hash, previous_refresh_hash, authenticated_at, expires_at)
         VALUES (gen_random_uuid(), $1, 'password', repeat('0', 64), repeat('1', 64), now(), now() + interval '7 days')`,
        [ada],
      ),
    ).rejects.toThrow(/auth_sessions_previous_check/);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { insertAccount } from './support/accounts';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M058_FILE = '058_sign_in_providers.sql';
const M058 = readFileSync(join(__dirname, '..', 'db', 'migrations', M058_FILE), 'utf8');

const COLUMNS = `SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
                   FROM information_schema.columns WHERE table_name = 'oidc_login_states' ORDER BY column_name`;
const CONSTRAINTS = `SELECT conrelid::regclass::text AS on, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
                      WHERE conrelid IN ('public.oidc_login_states'::regclass, 'public.auth_sessions'::regclass)
                      ORDER BY 1, 2`;
const BEFORE_058_REASONS = `('signed_out', 'revoked', 'others_revoked', 'password_changed', 'password_reset', 'refresh_reuse', 'operator')`;

describe('migration 058: a sign-in flow names the provider that began it and keeps the session it opened, and a disconnect may end a session (scratch DB)', () => {
  let upgraded: Client;
  let fresh: Client;

  const probed = async (db: Client): Promise<boolean> =>
    ((await db.query(CANARIES.find((c) => c.migration === M058_FILE)!.probe)).rowCount ?? 0) > 0;

  beforeAll(async () => {
    upgraded = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), fresh.connect()]);
    await upgraded.query(
      `ALTER TABLE oidc_login_states DROP COLUMN provider, DROP COLUMN spent_at, DROP COLUMN opened_session_id`,
    );
    await upgraded.query(`ALTER TABLE auth_sessions DROP CONSTRAINT auth_sessions_revoked_reason_check`);
    await upgraded.query(
      `ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_revoked_reason_check CHECK (revoked_reason IN ${BEFORE_058_REASONS})`,
    );
    await upgraded.query(
      `INSERT INTO oidc_login_states (state_hash, nonce, code_verifier, binding_hash, purpose, expires_at)
       VALUES ('under-way', 'n', 'v', 'b', 'sign_in', now() + interval '10 minutes')`,
    );
  }, 30_000);

  afterAll(async () => {
    await Promise.all([upgraded.end(), fresh.end()]);
  });

  it('builds what a fresh database has, names the oidc door on a flow already under way, and run again changes nothing', async () => {
    expect(await probed(upgraded)).toBe(false);

    await upgraded.query(M058);
    await upgraded.query(M058);

    expect((await upgraded.query(COLUMNS)).rows).toEqual((await fresh.query(COLUMNS)).rows);
    expect((await upgraded.query(CONSTRAINTS)).rows).toEqual((await fresh.query(CONSTRAINTS)).rows);
    expect((await upgraded.query(`SELECT state_hash, provider FROM oidc_login_states`)).rows).toEqual([
      { state_hash: 'under-way', provider: 'oidc' },
    ]);
    expect(await probed(upgraded)).toBe(true);
  });

  it('records a session a provider’s disconnect ended, and still refuses a reason it does not know', async () => {
    const { id } = await insertAccount(fresh, 'reasons', 'e2e-secret-key');
    const end = (reason: string) =>
      fresh.query(`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = $2 WHERE user_id = $1`, [
        id,
        reason,
      ]);
    await end('provider_disconnected');
    await expect(end('forgotten')).rejects.toThrow(/auth_sessions_revoked_reason_check/);
    expect(
      (await fresh.query(`SELECT revoked_reason FROM auth_sessions WHERE user_id = $1`, [id])).rows,
    ).toEqual([{ revoked_reason: 'provider_disconnected' }]);
  });

  it('takes a flow begun by each of the three providers, and refuses one naming any other', async () => {
    const begin = (state: string, provider: string) =>
      fresh.query(
        `INSERT INTO oidc_login_states (state_hash, nonce, code_verifier, binding_hash, purpose, provider, expires_at)
         VALUES ($1, 'n', 'v', 'b', 'sign_in', $2, now() + interval '10 minutes')`,
        [state, provider],
      );
    for (const provider of ['oidc', 'google', 'github']) await begin(`s-${provider}`, provider);
    await expect(begin('s-gitlab', 'gitlab')).rejects.toThrow(/oidc_login_states_provider_check/);
    expect((await fresh.query(`SELECT provider FROM oidc_login_states ORDER BY provider`)).rows).toEqual([
      { provider: 'github' },
      { provider: 'google' },
      { provider: 'oidc' },
    ]);
  });
});

import { lastReleaseWithout } from './support/earlier-build';
import { rollbackSuite } from './support/rollback';

const BEFORE_063 = lastReleaseWithout('apps/service/db/migrations/063_email_vouched.sql');
const SECRET = 'an-e2e-secret-key-for-vouched-addresses-across-a-rollback';
const NO_MAIL = { MOCK_AUTH: 'false', LOCAL_AUTH_ENABLED: 'true', SECRET_KEY: SECRET };
const PASSWORD = 'a-long-enough-passphrase';

/** Accounts an invite vouched for on this build, on the last release before 063 on the same database and back (child processes, password sign-in, no mail). */
describe(`addresses an invite vouched for, on ${BEFORE_063.tag} and back (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_063.sha, () => undefined);
  let base = '';

  const call = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const signIn = (email: string) => call('/api/auth/local/login', { email, password: PASSWORD });

  it('the earlier release signs in no vouched account until the per-account upgrades statement confirms the ones it names, and the release after keeps those confirmed and the rest vouched', async () => {
    const db = rollback.db();
    let service = await rollback.boot('this', NO_MAIL);
    base = service.base;
    const owner = await call('/api/auth/local/register', { email: 'owner@e2e.local', password: PASSWORD });
    expect(owner.status).toBe(201);
    const token = owner.body.token as string;
    const org = await call('/api/orgs', { name: 'Vouched across a rollback' }, token);
    const opened: Record<string, string> = {};
    for (const email of ['named@e2e.local', 'left-out@e2e.local']) {
      const invite = await call(
        `/api/orgs/${org.body.id as string}/invites`,
        { email, role: 'member' },
        token,
      );
      const made = await call('/api/auth/local/register', {
        email,
        password: PASSWORD,
        invite_token: invite.body.token,
      });
      expect(made.status).toBe(201);
      opened[email] = (made.body.user as { id: string }).id;
    }
    const standing = async () =>
      (
        await db.query(
          `SELECT email, email_verified, email_vouched FROM users WHERE email <> 'owner@e2e.local' ORDER BY email`,
        )
      ).rows;
    expect(await standing()).toEqual([
      { email: 'left-out@e2e.local', email_verified: false, email_vouched: true },
      { email: 'named@e2e.local', email_verified: false, email_vouched: true },
    ]);
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', NO_MAIL);
    base = service.base;
    expect([(await signIn('named@e2e.local')).status, (await signIn('left-out@e2e.local')).status]).toEqual([
      401, 401,
    ]);
    const candidates = await db.query(
      `SELECT u.id, u.email, u.created_at FROM users u
        WHERE u.email_vouched AND NOT u.email_verified AND u.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM users p WHERE lower(p.email) = lower(u.email) AND p.email_verified)
        ORDER BY u.created_at`,
    );
    expect(candidates.rows.map((row: { id: string }) => row.id)).toEqual([
      opened['named@e2e.local'],
      opened['left-out@e2e.local'],
    ]);
    await db.query(
      `UPDATE users u SET email_verified = true, email_vouched = false
        WHERE u.id = ANY($1::uuid[]) AND u.email_vouched AND u.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM users p WHERE lower(p.email) = lower(u.email) AND p.email_verified)`,
      [[opened['named@e2e.local']]],
    );
    expect([(await signIn('named@e2e.local')).status, (await signIn('left-out@e2e.local')).status]).toEqual([
      200, 401,
    ]);
    await service.crash();

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', NO_MAIL);
    base = service.base;
    expect(await standing()).toEqual([
      { email: 'left-out@e2e.local', email_verified: false, email_vouched: true },
      { email: 'named@e2e.local', email_verified: true, email_vouched: false },
    ]);
    expect([(await signIn('named@e2e.local')).status, (await signIn('left-out@e2e.local')).status]).toEqual([
      200, 200,
    ]);
    await service.crash();
  }, 300_000);
});

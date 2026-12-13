import { failureKeyOf } from '../src/auth/local/sign-in-failures';
import { insertAccount } from './support/accounts';
import { lastReleaseWithout } from './support/earlier-build';
import { breachedPassword } from './support/passwords';
import { rollbackSuite } from './support/rollback';

const BEFORE_056 = lastReleaseWithout('apps/service/db/migrations/056_password_protection.sql');
const SECRET = 'an-e2e-secret-key-for-password-protection-across-a-rollback';
const PASSWORD_SIGN_IN = { MOCK_AUTH: 'false', LOCAL_AUTH_ENABLED: 'true', SECRET_KEY: SECRET };

/** A paused address and a password set by the earlier release's operator CLI, on the last release before 056 on the same database and back (child processes). */
describe(`password protection on ${BEFORE_056.tag}, gone back to from this version and come back from (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_056.sha, () => undefined);
  let base = '';

  const login = async (email: string, password: string) => {
    const res = await fetch(`${base}/api/auth/local/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  it('pauses nothing there and checks no password there, and back here a breached password set there signs nothing in', async () => {
    const db = rollback.db();
    const ada = await insertAccount(db, 'rollback-protection-ada', SECRET);
    const bo = await insertAccount(db, 'rollback-protection-bo', SECRET);
    let service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    expect((await login(ada.email, ada.password)).status).toBe(200);
    await db.query(
      `INSERT INTO sign_in_failures (key_hash, failures, window_started_at, paused_until)
       VALUES ($1, 10, now(), now() + interval '1 hour')`,
      [failureKeyOf(SECRET, bo.email)],
    );
    expect((await login(bo.email, bo.password)).status).toBe(401);
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', PASSWORD_SIGN_IN);
    base = service.base;
    expect((await login(bo.email, bo.password)).status).toBe(200);
    const breached = breachedPassword();
    const set = await rollback.cli('earlier', 'set-password.cli.ts', [ada.email], {
      input: `${breached}\n${breached}\n`,
    });
    expect(set).toEqual({ code: 0, out: expect.stringContaining('Password updated') });
    expect((await login(ada.email, breached)).status).toBe(200);
    await service.crash();

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    const refused = await login(ada.email, breached);
    expect({ status: refused.status, code: refused.body.code }).toEqual({
      status: 403,
      code: 'password_breached',
    });
    expect((await login(bo.email, bo.password)).status).toBe(401);
    const cleared = await rollback.cli('this', 'set-password.cli.ts', [bo.email], {
      input: 'a-new-passphrase-nobody-guessed\na-new-passphrase-nobody-guessed\n',
      env: { SECRET_KEY: SECRET },
    });
    expect(cleared.code).toBe(0);
    expect((await login(bo.email, 'a-new-passphrase-nobody-guessed')).status).toBe(200);
  }, 300_000);
});

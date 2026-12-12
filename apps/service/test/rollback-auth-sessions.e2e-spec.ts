import { insertAccount, sessionFor } from './support/accounts';
import { lastReleaseWithout } from './support/earlier-build';
import { rollbackSuite } from './support/rollback';

const BEFORE_054 = lastReleaseWithout('apps/service/db/migrations/054_auth_sessions.sql');
const SECRET = 'an-e2e-secret-key-for-sessions-across-a-rollback';
const PASSWORD_SIGN_IN = { MOCK_AUTH: 'false', LOCAL_AUTH_ENABLED: 'true', SECRET_KEY: SECRET };

interface Answer {
  status: number;
  body: Record<string, unknown>;
  refresh: string | null;
}

/** Sessions this build opened, on the last release before 054 on the same database and back (child processes, password sign-in). */
describe(`sessions on ${BEFORE_054.tag}, gone back to from this version and come back from (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_054.sha, () => undefined);
  let base = '';

  const call = async (
    method: string,
    path: string,
    { body, token, cookie }: { body?: unknown; token?: string; cookie?: string } = {},
  ): Promise<Answer> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(cookie ? { cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const refresh = res.headers.getSetCookie().find((c) => c.startsWith('sarati_refresh=')) ?? null;
    return {
      status: res.status,
      body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
      refresh: refresh?.split(';')[0] ?? null,
    };
  };

  it("honours this build's access token there until it lapses, one signed out here included, reads its iat there as the last proof, and back here refuses that release's tokens once while this build's sessions carry on", async () => {
    const db = rollback.db();
    const person = await insertAccount(db, 'rollback-sessions', SECRET);
    const signIn = () =>
      call('POST', '/api/auth/local/login', { body: { email: person.email, password: person.password } });
    let service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    const here = await signIn();
    expect(here.status).toBe(200);
    expect(here.refresh).toMatch(/^sarati_refresh=/);
    const signedOut = await signIn();
    const out = await call('POST', '/api/auth/session/sign-out', {
      token: signedOut.body.token as string,
      cookie: signedOut.refresh!,
    });
    expect(out.status).toBe(204);
    const aged = await sessionFor(db, person.id, SECRET, { verifiedAgoMs: 11 * 60_000 });
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', PASSWORD_SIGN_IN);
    base = service.base;
    expect((await call('GET', '/api/auth/me', { token: here.body.token as string })).status).toBe(200);
    expect((await call('GET', '/api/auth/me', { token: signedOut.body.token as string })).status).toBe(200);
    const proofs = [here.body.token as string, aged].map(
      async (token) => (await call('GET', '/api/account/deletion', { token })).body.reauth_required,
    );
    expect(await Promise.all(proofs)).toEqual([false, true]);
    const there = await signIn();
    expect(there.status).toBe(200);
    expect((await call('GET', '/api/auth/me', { token: there.body.token as string })).status).toBe(200);
    await service.crash();

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    const stale = await call('GET', '/api/auth/me', { token: there.body.token as string });
    expect([stale.status, stale.body.code]).toEqual([401, 'token_rejected']);
    expect((await call('GET', '/api/auth/me', { token: here.body.token as string })).status).toBe(200);
    const rotated = await call('POST', '/api/auth/session/refresh', { cookie: here.refresh! });
    expect(rotated.status).toBe(200);
    expect(rotated.refresh).not.toBe(here.refresh);
    expect((await call('GET', '/api/auth/me', { token: rotated.body.token as string })).status).toBe(200);
    expect((await signIn()).status).toBe(200);
  }, 300_000);
});

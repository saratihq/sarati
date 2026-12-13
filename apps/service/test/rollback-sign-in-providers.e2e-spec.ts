import { insertAccount } from './support/accounts';
import { lastReleaseWithout } from './support/earlier-build';
import { GoogleFake } from './support/provider-fakes';
import { rollbackSuite } from './support/rollback';
import { newBinding } from './support/sso-app';

const BEFORE_058 = lastReleaseWithout('apps/service/db/migrations/058_sign_in_providers.sql');
const SECRET = 'an-e2e-secret-key-for-sign-in-providers-across-a-rollback';

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

interface Begun {
  binding: string;
  answer: URLSearchParams;
}

/** Google sign-in beside single sign-on, on the last release before 058 on the same database and back (child processes, loopback providers). */
describe(`sign-in providers on ${BEFORE_058.tag}, gone back to from this version and come back from (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_058.sha, () => undefined);
  const directory = new GoogleFake();
  const google = new GoogleFake();
  let base = '';

  beforeAll(async () => {
    await Promise.all([directory.start(), google.start()]);
  });

  afterAll(async () => {
    await Promise.all([directory.stop(), google.stop()]);
  });

  const call = async (path: string, body: unknown, token?: string): Promise<Answer> => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  const begin = async (
    path: string,
    provider: GoogleFake,
    login: string,
    extra: { token?: string; body?: Record<string, unknown> } = {},
  ): Promise<Begun> => {
    const { binding, bindingHash } = newBinding();
    const started = await call(path, { binding_hash: bindingHash, ...extra.body }, extra.token);
    expect(started.status).toBe(200);
    return { binding, answer: await provider.authorize(started.body.authorize_url as string, login) };
  };

  const complete = (path: string, { binding, answer }: Begun, token?: string): Promise<Answer> =>
    call(
      path,
      { code: answer.get('code'), state: answer.get('state'), iss: answer.get('iss'), binding },
      token,
    );

  const earlierEnv = (): Record<string, string> => ({
    MOCK_AUTH: 'false',
    LOCAL_AUTH_ENABLED: 'true',
    SECRET_KEY: SECRET,
    FRONTEND_URL: 'http://127.0.0.1:3999',
    OIDC_ISSUER: directory.issuer,
    OIDC_CLIENT_ID: directory.clientId,
    OIDC_CLIENT_SECRET: directory.clientSecret,
  });

  const thisEnv = (): Record<string, string> => ({
    ...earlierEnv(),
    AUTH_GOOGLE_CLIENT_ID: google.clientId,
    AUTH_GOOGLE_CLIENT_SECRET: google.clientSecret,
    AUTH_GOOGLE_ISSUER: google.issuer,
  });

  it('leaves a Google flow and identity untouched there, where a flow single sign-on starts is single sign-on’s, and back here both complete', async () => {
    const db = rollback.db();
    const owner = await insertAccount(db, 'rollback-providers', SECRET);
    google.add('owner', { email: owner.email });
    directory.add('dee', { email: 'dee@directory.example' });

    let service = await rollback.boot('this', thisEnv());
    base = service.base;
    const link = await begin('/api/auth/google/link/start', google, 'owner', { token: owner.session });
    const linked = await complete('/api/auth/google/link/complete', link, owner.session);
    expect(linked).toEqual({ status: 200, body: { connected: true, email: owner.email } });
    const googleFlow = await begin('/api/auth/google/start', google, 'owner');
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', earlierEnv());
    base = service.base;
    expect(
      (await call('/api/auth/local/login', { email: owner.email, password: owner.password })).status,
    ).toBe(200);
    const directoryFlow = await begin('/api/auth/oidc/start', directory, 'dee');
    const providers = await db.query<{ provider: string }>(
      `SELECT provider FROM oidc_login_states WHERE purpose = 'sign_in' ORDER BY created_at`,
    );
    expect(providers.rows.map((r) => r.provider)).toEqual(['google', 'oidc']);
    await service.crash();

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', thisEnv());
    base = service.base;
    const byGoogle = await complete('/api/auth/google/complete', googleFlow);
    expect([byGoogle.status, (byGoogle.body.user as { id?: string } | undefined)?.id]).toEqual([
      200,
      owner.id,
    ]);
    const byDirectory = await complete('/api/auth/oidc/complete', directoryFlow);
    expect([byDirectory.status, (byDirectory.body.user as { email?: string } | undefined)?.email]).toEqual([
      200,
      'dee@directory.example',
    ]);
    await service.crash();
  }, 300_000);

  it('leaves no state this version spent for that release to take, whether it refused the answer or signed in with it', async () => {
    const db = rollback.db();
    directory.add('fay', { email: 'fay@directory.example' });
    directory.add('gus', { email: 'gus@directory.example' });

    let service = await rollback.boot('this', thisEnv());
    base = service.base;
    const refused = await begin('/api/auth/oidc/start', directory, 'fay');
    const misbound = await complete('/api/auth/oidc/complete', { ...refused, binding: newBinding().binding });
    const signedIn = await begin('/api/auth/oidc/start', directory, 'gus');
    const here = [misbound, await complete('/api/auth/oidc/complete', signedIn)].map((a) => a.status);
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', earlierEnv());
    base = service.base;
    const there = [
      await complete('/api/auth/oidc/complete', refused),
      await complete('/api/auth/oidc/complete', signedIn),
    ].map((a) => [a.status, a.body.code]);
    await service.crash();
    const fay = await db.query(`SELECT 1 FROM users WHERE email = 'fay@directory.example'`);
    expect({ here, there, fay: fay.rows.length }).toEqual({
      here: [400, 200],
      there: [
        [400, 'oidc_state_invalid'],
        [400, 'oidc_state_invalid'],
      ],
      fay: 0,
    });
  }, 300_000);
});

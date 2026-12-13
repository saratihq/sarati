import { insertAccount } from './support/accounts';
import { lastReleaseWithout } from './support/earlier-build';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { GoogleFake } from './support/provider-fakes';
import { rollbackSuite } from './support/rollback';
import { ACCOUNT_EXISTS_SUBJECT } from './support/sign-up';
import { newBinding } from './support/sso-app';

const BEFORE_057 = lastReleaseWithout('apps/service/db/migrations/057_canonical_email.sql');
const SECRET = 'an-e2e-secret-key-for-one-account-per-mailbox-across-a-rollback';
const PASSWORD = 'a-long-enough-passphrase';

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** One account per mailbox on an open instance, on the last release before 057 on the same database and back (child processes, loopback provider, mail catcher and range fixture). */
describe(`one account per mailbox on ${BEFORE_057.tag}, gone back to from this version and come back from (e2e)`, () => {
  const ranges: string[] = [];
  const rollback = rollbackSuite(BEFORE_057.sha, (req, res) => {
    ranges.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/plain' }).end('');
  });
  const directory = new GoogleFake();
  let catcher: MailCatcher;
  let base = '';

  beforeAll(async () => {
    catcher = await startMailCatcher();
    await directory.start();
  });

  afterAll(async () => {
    await directory.stop();
    await catcher.close();
  });

  const call = async (path: string, body: unknown, token?: string): Promise<Answer> => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  const startDirectory = async (login: string) => {
    const { binding, bindingHash } = newBinding();
    const started = await call('/api/auth/oidc/start', { binding_hash: bindingHash });
    expect(started.status).toBe(200);
    return { binding, answer: await directory.authorize(started.body.authorize_url as string, login) };
  };

  const completeDirectory = ({ binding, answer }: Awaited<ReturnType<typeof startDirectory>>) =>
    call('/api/auth/oidc/complete', {
      code: answer.get('code'),
      state: answer.get('state'),
      iss: answer.get('iss'),
      binding,
    });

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
    OPEN_SIGNUP: 'true',
    PWNED_PASSWORDS_URL: rollback.fixtureUrl(''),
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(catcher.port),
    EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
  });

  const held = async (): Promise<string[]> =>
    (
      await rollback
        .db()
        .query<{ email: string }>(
          `SELECT email FROM users WHERE email LIKE '%@gmail.com' OR email LIKE '%@googlemail.com' ORDER BY email COLLATE "C"`,
        )
    ).rows.map((r) => r.email);

  it('keeps both accounts that release, ignoring every open sign-up setting, made on one mailbox, and every flow either started, and back here a third spelling of that mailbox makes none', async () => {
    const db = rollback.db();
    const owner = await insertAccount(db, 'rollback-mailbox-owner', SECRET);
    const first = await insertAccount(db, 'rollback-mailbox-first', SECRET);
    await db.query(`UPDATE users SET email = 'jsmith@gmail.com' WHERE id = $1`, [first.id]);
    directory.add('dee', { email: 'dee@directory.example' });
    directory.add('eve', { email: 'eve@directory.example' });

    let service = await rollback.boot('this', thisEnv());
    base = service.base;
    const org = await call('/api/orgs', { name: 'Mailbox org' }, owner.session);
    const invite = await call(
      `/api/orgs/${org.body.id as string}/invites`,
      { email: 'j.smith@gmail.com', role: 'member' },
      owner.session,
    );
    expect(invite.status).toBe(201);
    const startedHere = await startDirectory('dee');
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', {
      ...thisEnv(),
      SIGNUP_ALLOWED_DOMAINS: 'elsewhere.example',
      TURNSTILE_SITE_KEY: '2x00000000000000000000AB',
      TURNSTILE_SECRET_KEY: '2x0000000000000000000000000000000AA',
    });
    base = service.base;
    const second = await call('/api/auth/local/register', {
      email: 'j.smith@gmail.com',
      password: PASSWORD,
      invite_token: invite.body.token,
    });
    expect(second.status).toBe(201);
    expect((await completeDirectory(startedHere)).status).toBe(200);
    const startedThere = await startDirectory('eve');
    await service.crash();
    expect(await held()).toEqual(['j.smith@gmail.com', 'jsmith@gmail.com']);

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', thisEnv());
    base = service.base;
    const byPassword = [
      await call('/api/auth/local/login', { email: 'jsmith@gmail.com', password: first.password }),
      await call('/api/auth/local/login', { email: 'j.smith@gmail.com', password: PASSWORD }),
    ].map((a) => a.status);
    expect(byPassword).toEqual([200, 200]);
    expect((await completeDirectory(startedThere)).status).toBe(200);

    const third = await call('/api/auth/local/register', {
      email: 'JSmith+x@googlemail.com',
      password: PASSWORD,
    });
    expect(third.status).toBe(202);
    const notice = await catcher.to('jsmith+x@googlemail.com', ACCOUNT_EXISTS_SUBJECT);
    expect(notice.text).toContain('jsmith@gmail.com');
    expect(await held()).toEqual(['j.smith@gmail.com', 'jsmith@gmail.com']);
    expect(ranges.every((path) => /^\/range\/[0-9A-F]{5}$/.test(path))).toBe(true);
    await service.crash();
  }, 300_000);
});

import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';

import { lastReleaseWithout, runBuild } from './support/earlier-build';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const LAST = lastReleaseWithout('apps/service/db/migrations/059_clerk_threads_rekey.sql');
const SECRET = 'an-e2e-secret-key-for-the-clerk-upgrade';
const PASSWORD = 'a-long-enough-passphrase';
const ADA = 'user_2AdaLovelaceMadeByClerkOne';
const GRACE = 'user_2GraceHopperMadeByClerkTwo';
const LOST = 'user_2NoProfileMadeByClerkTwo0';

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** Data a Clerk-configured instance made on the last release, then this build on it with its .env unchanged (child processes, a loopback Clerk). */
describe(`an instance that signed people in through Clerk on ${LAST.tag}, upgraded to this version (e2e)`, () => {
  let earlier = '';
  let databaseUrl = '';
  let db: Client;
  let service: ServiceProcess | undefined;
  let sign: (sub: string) => Promise<string>;
  let keys: { keys: unknown[] } = { keys: [] };
  let clerkEnv: Record<string, string> = {};
  const profiles = new Map<string, string>();
  const clerk = createServer((req, res) => {
    const user = /^\/v1\/users\/([^/]+)$/.exec(req.url ?? '')?.[1];
    const email = user ? profiles.get(user) : undefined;
    const body =
      req.url === '/.well-known/jwks.json'
        ? keys
        : email
          ? { primary_email_address_id: 'e1', email_addresses: [{ id: 'e1', email_address: email }] }
          : null;
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });

  beforeAll(async () => {
    earlier = await runBuild(LAST.sha);
    databaseUrl = await createE2eDatabase(ADMIN_URL, join(earlier, 'db', 'schema.sql'));
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await new Promise<void>((resolve) => clerk.listen(0, '127.0.0.1', resolve));
    const issuer = `http://127.0.0.1:${(clerk.address() as AddressInfo).port}`;
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    keys = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };
    sign = (sub) =>
      new SignJWT({ azp: 'http://localhost:3100' })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(issuer)
        .setSubject(sub)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey);
    clerkEnv = {
      MOCK_AUTH: 'false',
      DBOS_ENABLED: 'false',
      SECRET_KEY: SECRET,
      CLERK_ISSUER: issuer,
      CLERK_API_URL: issuer,
      CLERK_SECRET_KEY: 'sk_test_loopback-clerk',
      CLERK_AUTHORIZED_PARTIES: 'http://localhost:3100',
    };
  }, 300_000);

  afterAll(async () => {
    await service?.crash();
    await db?.end();
    clerk.closeAllConnections();
    await new Promise((resolve) => clerk.close(resolve));
  }, 60_000);

  const call = async (method: string, path: string, opts: { body?: unknown; token?: string } = {}) => {
    const res = await fetch(`${service!.base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Answer['body'] };
  };

  const migrate = async (): Promise<string> =>
    (
      await promisify(execFile)(process.execPath, ['scripts/migrate-db.mjs'], {
        cwd: THIS_SERVICE,
        env: { ...process.env, DATABASE_URL: databaseUrl },
      })
    ).stdout;

  const threads = async (): Promise<Array<{ id: string; user_key: string; messages: number }>> =>
    (
      await db.query<{ id: string; user_key: string; messages: number }>(
        `SELECT t.id, t.user_key, count(e.seq)::int AS messages
           FROM composer_threads t LEFT JOIN composer_thread_events e ON e.thread_id = t.id
          GROUP BY t.id ORDER BY t.id`,
      )
    ).rows;

  const setPassword = (email: string): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', 'src/scripts/set-password.cli.ts', email],
        { cwd: THIS_SERVICE, env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl, SECRET_KEY: SECRET } },
        (error, stdout, stderr) =>
          resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
      );
      child.stdin?.end(`${PASSWORD}\n${PASSWORD}\n`);
    });

  it(`warns about the retired variables, turns passwords on and counts who needs one until they have a way in, refuses a Clerk token, keeps each thread under the account it belongs to, and gone back to ${LAST.tag} signs Clerk in to that same account, whose empty thread there never replaces the moved one`, async () => {
    service = await bootService({ service: earlier, earlier: true, databaseUrl, env: clerkEnv });
    profiles.set(ADA, 'ada@e2e.local');
    profiles.set(GRACE, 'grace@e2e.local');
    const ada = await call('GET', '/api/auth/me', { token: await sign(ADA) });
    const lost = await call('GET', '/api/auth/me', { token: await sign(LOST) });
    const grace = await call('GET', '/api/auth/me', { token: await sign(GRACE) });
    expect([ada.status, lost.status, grace.status]).toEqual([200, 200, 200]);
    await db.query(
      `INSERT INTO user_identities (id, user_id, issuer, subject) VALUES (gen_random_uuid(), $1, 'https://idp.e2e.local', 'grace')`,
      [(grace.body.user as { id: string }).id],
    );
    const adaId = (ada.body.user as { id: string }).id;
    expect((lost.body.user as { email: string }).email).toBe(`${LOST}@users.clerk.local`);
    const thread = await db.query<{ id: string }>(
      `INSERT INTO composer_threads (user_key, workflow_id, last_seq) VALUES ($1, NULL, 1) RETURNING id`,
      [ADA],
    );
    await db.query(`INSERT INTO composer_thread_events (thread_id, seq, event) VALUES ($1, 1, '{}')`, [
      thread.rows[0]!.id,
    ]);
    await service.crash();

    expect(await migrate()).toContain('applied 059_clerk_threads_rekey.sql');
    service = await bootService({ service: THIS_SERVICE, databaseUrl, env: clerkEnv });
    await service.logged('Clerk made holds a placeholder address');
    for (const said of [
      'CLERK_ISSUER, CLERK_SECRET_KEY, CLERK_API_URL, CLERK_AUTHORIZED_PARTIES are no longer read',
      'Email and password sign-in is now on: Clerk no longer turns it off, and LOCAL_AUTH_ENABLED is unset. Sign-up is invite-only once this instance has an account.',
      '1 account Clerk made has no password and no other way in — set one with sarati-set-password',
      '1 account Clerk made holds a placeholder address ending in @users.clerk.local, which receives no mail — set its password with sarati-set-password',
    ]) {
      expect(service.log()).toContain(said);
    }

    const status = await call('GET', '/api/auth/local/status');
    expect([status.body.enabled, status.body.awaiting_bootstrap]).toEqual([true, false]);
    const stranger = await call('POST', '/api/auth/local/register', {
      body: { email: 'stranger@e2e.local', password: PASSWORD },
    });
    expect([stranger.status, stranger.body.code]).toEqual([403, 'signup_closed']);
    const viaClerk = await call('GET', '/api/auth/me', { token: await sign(ADA) });
    expect([viaClerk.status, viaClerk.body.code]).toEqual([401, 'token_rejected']);

    expect(await setPassword('ada@e2e.local')).toEqual({
      code: 0,
      out: expect.stringContaining('Password updated for ada@e2e.local'),
    });
    const signedIn = await call('POST', '/api/auth/local/login', {
      body: { email: 'ada@e2e.local', password: PASSWORD },
    });
    expect(signedIn.status).toBe(200);
    const token = signedIn.body.token as string;
    expect(decodeJwt(token).sub).toBe(adaId);
    const moved = [{ id: thread.rows[0]!.id, user_key: adaId, messages: 1 }];
    expect(await threads()).toEqual(moved);

    await service.crash();
    service = await bootService({ service: earlier, earlier: true, databaseUrl, env: clerkEnv });
    const back = await call('GET', '/api/auth/me', { token: await sign(ADA) });
    expect([back.status, (back.body.user as { id: string }).id]).toEqual([200, adaId]);
    const reopened = await db.query(
      `INSERT INTO composer_threads (user_key, workflow_id) VALUES ($1, NULL) ON CONFLICT DO NOTHING RETURNING id`,
      [ADA],
    );
    expect(reopened.rowCount).toBe(1);
    await service.crash();
    expect(await migrate()).toContain('applied 059_clerk_threads_rekey.sql');
    expect(await threads()).toEqual(moved);
    service = await bootService({ service: THIS_SERVICE, databaseUrl, env: clerkEnv });
    await service.logged('Clerk made holds a placeholder address');
    expect(service.log()).not.toMatch(/Clerk made ha(s|ve) no password/);

    const leaving = await call('POST', '/api/account/deletion', {
      token,
      body: { confirm_email: 'ada@e2e.local' },
    });
    expect([leaving.status, leaving.body]).toEqual([202, { status: 'deleting' }]);
  }, 300_000);
});

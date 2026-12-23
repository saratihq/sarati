import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import type request from 'supertest';

import { ADMISSION_LOCK_SPACE } from '../src/database/advisory-lock-spaces';
import { type Account, insertAccount, sessionFor } from './support/accounts';
import { lockProbes, pause, waitingIn } from './support/lock-probes';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { OidcBrowser } from './support/oidc-browser';
import { type RealIdp, startRealIdp } from './support/oidc-idp';
import { RESET_CODE_SUBJECT, USE_PROVIDER_SUBJECT } from './support/passwords';
import { GithubFake, GoogleFake } from './support/provider-fakes';
import { THIS_SERVICE } from './support/service-process';
import { codeIn } from './support/sign-up';
import {
  REDIRECT_URI,
  SSO_SECRET_KEY,
  bootSsoApp,
  clientAddress,
  from,
  newBinding,
  snapshotEnv,
} from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

type Provider = 'google' | 'github';

interface Flow {
  provider: Provider;
  binding: string;
  state: string;
  authorizeUrl: URL;
  address: string;
}

const GOOGLE_ISSUER = 'https://accounts.google.com';
const GITHUB_ISSUER = 'https://github.com';
const PASSWORD = 'a-long-enough-passphrase';
const SAME_SITE = { 'Sec-Fetch-Site': 'same-origin' };

function refreshCookieOf(res: request.Response): string {
  const raw = ([] as string[])
    .concat(res.headers['set-cookie'] ?? [])
    .find((cookie) => cookie.startsWith('sarati_refresh='));
  if (!raw) throw new Error('the sign-in set no refresh cookie');
  return raw.split(';')[0]!.slice('sarati_refresh='.length);
}

/** Sign-in with Google and GitHub against loopback fakes of both: a real authorize redirect, PKCE-checked code exchanges, signed ID tokens, GitHub's REST reads and token revocation (e2e, isolated DB per instance). */
describe('sign-in with Google and GitHub (e2e, isolated DB)', () => {
  const google = new GoogleFake();
  const github = new GithubFake();
  let app: INestApplication;
  let db: Client;
  let side: Client;
  let catcher: MailCatcher | undefined;
  let restoreEnv: () => void;
  let databaseUrl = '';
  const probes = lockProbes(
    () => app,
    () => db,
  );

  const providersEnv = (): Record<string, string> => ({
    AUTH_GOOGLE_CLIENT_ID: google.clientId,
    AUTH_GOOGLE_CLIENT_SECRET: google.clientSecret,
    AUTH_GOOGLE_ISSUER: google.issuer,
    AUTH_GITHUB_CLIENT_ID: github.clientId,
    AUTH_GITHUB_CLIENT_SECRET: github.clientSecret,
    AUTH_GITHUB_URL: github.webUrl,
    AUTH_GITHUB_API_URL: github.apiUrl,
  });

  async function freshInstance(env: Record<string, string> = providersEnv()): Promise<void> {
    await app?.close();
    await db?.end();
    await side?.end();
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    side = new Client({ connectionString: databaseUrl });
    await Promise.all([db.connect(), side.connect()]);
    app = await bootSsoApp(databaseUrl, env);
  }

  const fake = (provider: Provider): GoogleFake | GithubFake => (provider === 'google' ? google : github);

  async function begin(
    provider: Provider,
    opts: { path?: string; token?: string; body?: Record<string, unknown> } = {},
  ): Promise<Flow> {
    const address = clientAddress();
    const { binding, bindingHash } = newBinding();
    const req = from(app, address).post(opts.path ?? `/api/auth/${provider}/start`);
    if (opts.token) void req.set('Authorization', `Bearer ${opts.token}`);
    const res = await req.send({ binding_hash: bindingHash, ...opts.body }).expect(200);
    return {
      provider,
      binding,
      state: res.body.state as string,
      authorizeUrl: new URL(res.body.authorize_url as string),
      address,
    };
  }

  async function finish(
    flow: Flow,
    login: string,
    opts: { path?: string; token?: string } = {},
  ): Promise<request.Response> {
    const back = await fake(flow.provider).authorize(flow.authorizeUrl.toString(), login);
    const req = from(app, flow.address).post(opts.path ?? `/api/auth/${flow.provider}/complete`);
    if (opts.token) void req.set('Authorization', `Bearer ${opts.token}`);
    const iss = back.get('iss');
    return req.send({
      code: back.get('code'),
      state: back.get('state'),
      binding: flow.binding,
      ...(iss === null ? {} : { iss }),
    });
  }

  const signIn = async (provider: Provider, login: string, inviteToken?: string): Promise<request.Response> =>
    finish(await begin(provider, inviteToken ? { body: { invite_token: inviteToken } } : {}), login);

  const counts = async (): Promise<number[]> => {
    const n = async (table: string) =>
      (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;
    return [await n('users'), await n('user_identities'), await n('org_members')];
  };

  const me = async (token: string) =>
    (await from(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`).expect(200)).body as {
      user: { id: string; email: string };
      sign_in: { password: boolean; providers: Record<string, { connected: boolean; email: string | null }> };
    };

  async function owner(): Promise<{ id: string; token: string }> {
    const res = await from(app)
      .post('/api/auth/local/register')
      .send({ email: 'owner@example.com', password: PASSWORD })
      .expect(201);
    return { id: res.body.user.id as string, token: res.body.token as string };
  }

  async function inviteTo(token: string, email: string): Promise<string> {
    const org = await from(app)
      .post('/api/orgs')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: `Org for ${email}` })
      .expect(201);
    const invite = await from(app)
      .post(`/api/orgs/${org.body.id as string}/invites`)
      .set('Authorization', `Bearer ${token}`)
      .send({ email, role: 'member' })
      .expect(201);
    return invite.body.token as string;
  }

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    await Promise.all([google.start(), github.start()]);
    google.add('ada', { email: 'ada@example.com', name: 'Ada Lovelace' });
    google.add('bare', { email: 'bare@example.com', iss: google.bareIssuer });
    google.add('forged', { email: 'forged@example.com', iss: 'https://accounts.example.com' });
    google.add('unverified', { email: 'unverified@example.com', email_verified: false });
    google.add('taken', { email: 'owner@example.com' });
    github.add('octo', [
      { email: 'octo@example.com', primary: true, verified: true, visibility: 'private' },
      { email: 'octo.work@example.com', primary: false, verified: true, visibility: null },
      { email: '4000001+octo@users.noreply.github.com', primary: false, verified: true, visibility: null },
      { email: 'octo.unproven@example.com', primary: false, verified: false, visibility: null },
    ]);
    github.add('unverified', [
      { email: 'gh.unverified@example.com', primary: true, verified: false, visibility: null },
    ]);
    github.add('proven', [
      { email: 'proven@example.com', primary: true, verified: true, visibility: null },
      { email: 'proven.other@example.com', primary: false, verified: false, visibility: null },
    ]);
    github.add('taken', [{ email: 'owner@example.com', primary: true, verified: true, visibility: null }]);
  });

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await side?.end();
    await Promise.all([google.stop(), github.stop(), catcher?.close()]);
    restoreEnv();
  });

  beforeEach(() => github.reset());

  describe('configured providers', () => {
    beforeAll(() =>
      freshInstance({
        AUTH_GITHUB_CLIENT_ID: github.clientId,
        AUTH_GITHUB_CLIENT_SECRET: github.clientSecret,
        AUTH_GITHUB_URL: github.webUrl,
        AUTH_GITHUB_API_URL: github.apiUrl,
      }),
    );

    it('shows only the providers its operator set, and answers 404 for any other', async () => {
      const status = await from(app).get('/api/auth/local/status').expect(200);
      expect(status.body).toMatchObject({ enabled: true, oidc: false, providers: ['github'] });
      const off = await from(app)
        .post('/api/auth/google/start')
        .send({ binding_hash: newBinding().bindingHash });
      expect({ status: off.status, code: off.body.code }).toEqual({ status: 404, code: 'oidc_disabled' });
      await from(app)
        .post('/api/auth/gitlab/start')
        .send({ binding_hash: newBinding().bindingHash })
        .expect(404);
    });

    it('sends GitHub the S256 challenge and asks only for user:email, picking the account again only when asked', async () => {
      const plain = (await begin('github')).authorizeUrl;
      expect(`${plain.origin}${plain.pathname}`).toBe(`${github.webUrl}/login/oauth/authorize`);
      expect(Object.fromEntries(plain.searchParams)).toEqual({
        client_id: github.clientId,
        redirect_uri: 'http://127.0.0.1:3999/auth/github/callback',
        scope: 'user:email',
        state: expect.any(String),
        code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        code_challenge_method: 'S256',
      });
      const chosen = (await begin('github', { body: { choose_account: true } })).authorizeUrl;
      expect(chosen.searchParams.get('prompt')).toBe('select_account');
    });
  });

  describe('a fresh instance', () => {
    let adaToken = '';
    beforeAll(() => freshInstance());

    it('makes its first account by Google, owner of its own workspace, stored under Google’s own issuer whatever address reached it', async () => {
      const res = await signIn('google', 'ada');
      expect(res.status).toBe(200);
      expect(res.body.user).toEqual({
        id: expect.any(String),
        email: 'ada@example.com',
        name: 'Ada Lovelace',
      });
      const id = res.body.user.id as string;
      expect((await me(res.body.token as string)).sign_in).toEqual({
        password: false,
        providers: {
          google: { connected: true, email: 'ada@example.com' },
          github: { connected: false, email: null },
        },
        two_step: { on: false, backup_codes_left: 0 },
      });
      const stored = await db.query(
        `SELECT (SELECT issuer FROM user_identities WHERE user_id = $1) AS issuer,
                (SELECT idp FROM auth_sessions WHERE user_id = $1) AS idp,
                (SELECT payload->>'method' FROM domain_events WHERE type = 'user.provisioned' AND subject_id = $1::text) AS method,
                (SELECT role FROM org_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1 AND o.is_personal) AS role`,
        [id],
      );
      expect(stored.rows).toEqual([
        { issuer: GOOGLE_ISSUER, idp: GOOGLE_ISSUER, method: 'google', role: 'owner' },
      ]);
      const again = await signIn('google', 'ada');
      expect(again.body.user.id).toBe(id);
      adaToken = again.body.token as string;
    });

    it('takes an ID token in either of Google’s issuer forms, and refuses any other, making nothing', async () => {
      const bare = await signIn('google', 'bare', await inviteTo(adaToken, 'bare@example.com'));
      expect(bare.status).toBe(200);
      expect(bare.body.joined_org_id).toEqual(expect.any(String));

      const before = await counts();
      const forged = await signIn('google', 'forged');
      expect({ status: forged.status, code: forged.body.code }).toEqual({
        status: 401,
        code: 'oidc_token_rejected',
      });
      expect(await counts()).toEqual(before);
    });
  });

  describe('an instance with an owner', () => {
    let ownerId = '';
    let ownerToken = '';
    beforeAll(async () => {
      await freshInstance();
      ({ id: ownerId, token: ownerToken } = await owner());
    });

    it('refuses a Google stranger and a GitHub stranger exactly as it refuses a password stranger', async () => {
      const before = await counts();
      const password = await from(app)
        .post('/api/auth/local/register')
        .send({ email: 'stranger@example.com', password: PASSWORD });
      const viaGoogle = await signIn('google', 'ada');
      const viaGithub = await signIn('github', 'octo');
      const answer = (res: request.Response) => ({ status: res.status, body: res.body as unknown });
      expect(answer(password)).toEqual({
        status: 403,
        body: expect.objectContaining({ code: 'signup_closed' }),
      });
      expect(answer(viaGoogle)).toEqual(answer(password));
      expect(answer(viaGithub)).toEqual(answer(password));
      expect(await counts()).toEqual(before);
    });

    it('refuses an invite an earlier release made into a personal workspace as signup_closed, through Google and GitHub alike', async () => {
      const before = await counts();
      for (const [provider, login, email] of [
        ['google', 'ada', 'ada@example.com'],
        ['github', 'octo', 'octo@example.com'],
      ] as const) {
        const token = randomBytes(24).toString('hex');
        await db.query(
          `INSERT INTO org_invites (id, org_id, email, role, token, created_by, created_at, expires_at)
           SELECT gen_random_uuid(), id, $2, 'member', $3, $1, now(), now() + interval '14 days'
             FROM organizations WHERE personal_owner_id = $1`,
          [ownerId, email, token],
        );
        const res = await signIn(provider, login, token);
        expect({ status: res.status, code: res.body.code }).toEqual({ status: 403, code: 'signup_closed' });
      }
      expect(await counts()).toEqual(before);
    });

    it('lets an invite in through GitHub at the verified address it was sent to, though not GitHub’s primary', async () => {
      const token = await inviteTo(ownerToken, 'octo.work@example.com');
      const res = await signIn('github', 'octo', token);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        user: { email: 'octo.work@example.com' },
        joined_org_id: expect.any(String),
      });
      const identity = await db.query(
        `SELECT issuer, subject, email_at_link FROM user_identities WHERE user_id = $1`,
        [res.body.user.id],
      );
      expect(identity.rows).toEqual([
        {
          issuer: GITHUB_ISSUER,
          subject: String(github.accounts.get('octo')!.id),
          email_at_link: 'octo.work@example.com',
        },
      ]);
    });

    it('keeps a GitHub account whose login was renamed, since its numeric id is who it is', async () => {
      const first = await signIn('github', 'octo');
      github.accounts.get('octo')!.login = 'octo-renamed';
      github.accounts.get('octo')!.name = 'Octo Renamed';
      const again = await signIn('github', 'octo');
      expect(again.status).toBe(200);
      expect(again.body.user.id).toBe(first.body.user.id);
    });

    it('revokes every GitHub token it was given, and names the API version and itself on every call', async () => {
      const revokedBefore = github.revoked.length;
      const exchanged = github.sent('/login/oauth/access_token').length;
      expect((await signIn('github', 'octo')).status).toBe(200);
      expect(github.sent('/login/oauth/access_token')).toHaveLength(exchanged + 1);
      expect(github.revoked).toHaveLength(revokedBefore + 1);
      for (const call of [...github.sent('/api/user'), ...github.sent('/api/user/emails')]) {
        expect(call.headers).toMatchObject({
          accept: 'application/vnd.github+json',
          'user-agent': 'Sarati',
          'x-github-api-version': '2026-03-10',
        });
      }
      expect(github.sent('/api/user/emails').at(-1)!.query.get('per_page')).toBe('100');
    });

    it('answers with no refresh token GitHub sent beside the access token, and keeps it nowhere a sign-in writes', async () => {
      const sentBefore = github.refreshTokens.length;
      const res = await signIn('github', 'octo');
      expect(res.status).toBe(200);
      expect(github.refreshTokens).toHaveLength(sentBefore + 1);
      const sent = github.refreshTokens.at(-1)!;
      expect(JSON.stringify([res.body, res.headers])).not.toContain(sent);
      for (const table of [
        'users',
        'user_identities',
        'auth_sessions',
        'oidc_login_states',
        'domain_events',
      ]) {
        const { rows } = await db.query(`SELECT 1 FROM ${table} t WHERE strpos(t::text, $1) > 0`, [sent]);
        expect({ table, rows }).toEqual({ table, rows: [] });
      }
    });

    it('refuses an invite through an address the provider did not confirm, and makes nothing', async () => {
      const token = await inviteTo(ownerToken, 'proven.other@example.com');
      const before = await counts();
      const res = await signIn('github', 'proven', token);
      expect({ status: res.status, code: res.body.code }).toEqual({
        status: 403,
        code: 'invite_email_mismatch',
      });
      expect(await counts()).toEqual(before);
    });

    it('answers a new identity at an address an account holds with 409 and that account’s ways in, never adopting it', async () => {
      const before = await counts();
      for (const provider of ['google', 'github'] as const) {
        const res = await signIn(provider, 'taken');
        expect({ status: res.status, body: res.body as unknown }).toEqual({
          status: 409,
          body: expect.objectContaining({ code: 'oidc_account_exists', provider, ways_in: ['password'] }),
        });
      }
      expect(await counts()).toEqual(before);
    });

    it('refuses what GitHub refuses, whatever status it answers with, and makes nothing', async () => {
      const before = await counts();
      const refusedWith = async (set: () => void, login = 'octo'): Promise<unknown> => {
        github.reset();
        set();
        const res = await signIn('github', login);
        return { status: res.status, code: res.body.code };
      };
      expect(await refusedWith(() => (github.tokenError = 'bad_verification_code'))).toEqual({
        status: 401,
        code: 'oidc_token_rejected',
      });
      expect(await refusedWith(() => (github.tokenError = 'incorrect_client_credentials'))).toEqual({
        status: 502,
        code: 'oidc_unavailable',
      });
      expect(await refusedWith(() => (github.tokenError = 'unverified_user_email'))).toEqual({
        status: 403,
        code: 'oidc_email_unverified',
      });
      const revokedBefore = github.revoked.length;
      expect(await refusedWith(() => (github.grantedScope = 'read:user'))).toEqual({
        status: 403,
        code: 'github_email_scope_missing',
      });
      expect(github.revoked).toHaveLength(revokedBefore + 1);
      for (const status of [403, 404]) {
        expect(await refusedWith(() => (github.emailsStatus = status))).toEqual({
          status: 403,
          code: 'github_email_scope_missing',
        });
      }
      expect(await refusedWith(() => undefined, 'unverified')).toEqual({
        status: 403,
        code: 'oidc_email_unverified',
      });
      expect(await counts()).toEqual(before);
    });

    it('refuses a Google account whose address Google did not confirm', async () => {
      const res = await signIn('google', 'unverified');
      expect({ status: res.status, code: res.body.code }).toEqual({
        status: 403,
        code: 'oidc_email_unverified',
      });
    });

    it('takes an answer only on the callback of the provider that began the flow, spending the state either way', async () => {
      const flow = await begin('google');
      const back = await google.authorize(flow.authorizeUrl.toString(), 'ada');
      const answer = { code: back.get('code'), state: back.get('state'), binding: flow.binding };
      const crossed = await from(app, flow.address).post('/api/auth/github/complete').send(answer);
      expect({ status: crossed.status, code: crossed.body.code }).toEqual({
        status: 400,
        code: 'oidc_state_invalid',
      });
      const retried = await from(app, flow.address)
        .post('/api/auth/google/complete')
        .send({ ...answer, iss: back.get('iss') });
      expect({ status: retried.status, code: retried.body.code }).toEqual({
        status: 400,
        code: 'oidc_state_invalid',
      });
    });
  });

  describe('a provider address mail cannot be delivered to', () => {
    beforeAll(async () => {
      await freshInstance();
      google.add('fullwidth', { email: 'eve@ｅxample.com' });
      github.add('fullwidth', [
        { email: 'eve@ｅxample.com', primary: true, verified: true, visibility: null },
        { email: 'eve@example.com', primary: false, verified: true, visibility: null },
      ]);
    });

    it('refuses a first account at it, through Google and GitHub alike, storing nothing', async () => {
      for (const provider of ['google', 'github'] as const) {
        const res = await signIn(provider, 'fullwidth');
        expect({ status: res.status, code: res.body.code }).toEqual({
          status: 403,
          code: 'oidc_email_missing',
        });
      }
      expect(await counts()).toEqual([0, 0, 0]);
    });

    it('connects the provider without storing it', async () => {
      await freshInstance();
      const account = await owner();
      const flow = await begin('github', { path: '/api/auth/github/link/start', token: account.token });
      const linked = await finish(flow, 'fullwidth', {
        path: '/api/auth/github/link/complete',
        token: account.token,
      });
      expect({ status: linked.status, body: linked.body as unknown }).toEqual({
        status: 200,
        body: { connected: true, email: null },
      });
      const stored = await db.query(`SELECT email_at_link FROM user_identities WHERE user_id = $1`, [
        account.id,
      ]);
      expect(stored.rows).toEqual([{ email_at_link: null }]);
    });
  });

  describe('an address in another spelling of its domain', () => {
    let kim = { id: '', token: '' };
    beforeAll(async () => {
      await freshInstance();
      google.add('kim', { email: 'KIM@xn--bcher-kva.example' });
      github.add('kim', [
        { email: 'kim@XN--BCHER-KVA.example', primary: true, verified: true, visibility: null },
      ]);
      github.add('zoe', [
        { email: 'Zoe@xn--bcher-kva.EXAMPLE', primary: true, verified: true, visibility: null },
      ]);
      google.add('ama', { email: 'ama@ꮳꮃꭹ.test' });
      github.add('ama', [{ email: 'AMA@ᏣᎳᎩ.TEST', primary: true, verified: true, visibility: null }]);
      const res = await from(app)
        .post('/api/auth/local/register')
        .send({ email: 'Kim@XN--BCHER-KVA.example', password: PASSWORD })
        .expect(201);
      expect(res.body.user.email).toBe('kim@bücher.example');
      kim = { id: res.body.user.id as string, token: res.body.token as string };
    });

    const linkedAt = async (userId: string): Promise<unknown> =>
      (await db.query(`SELECT email_at_link FROM user_identities WHERE user_id = $1`, [userId])).rows;

    it('finds the account at its mailbox whichever spelling of its domain the provider sends, answering 409 and never making another', async () => {
      const before = await counts();
      for (const provider of ['google', 'github'] as const) {
        const res = await signIn(provider, 'kim');
        expect({ status: res.status, body: res.body as unknown }).toEqual({
          status: 409,
          body: expect.objectContaining({ code: 'oidc_account_exists', provider, ways_in: ['password'] }),
        });
      }
      expect(await counts()).toEqual(before);
    });

    it('admits an invite through the provider’s other spelling of its domain, holding the invite’s one spelling — a Cherokee domain in ASCII', async () => {
      const zoe = await signIn('github', 'zoe', await inviteTo(kim.token, 'zoe@BÜCHER.example'));
      expect(zoe.status).toBe(200);
      expect(zoe.body).toMatchObject({
        user: { email: 'zoe@bücher.example' },
        joined_org_id: expect.any(String),
      });
      expect(await linkedAt(zoe.body.user.id as string)).toEqual([{ email_at_link: 'zoe@bücher.example' }]);

      const ama = await signIn('google', 'ama', await inviteTo(kim.token, 'ama@ᏣᎳᎩ.test'));
      expect(ama.status).toBe(200);
      expect(ama.body).toMatchObject({
        user: { email: 'ama@xn--f9dt7l.test' },
        joined_org_id: expect.any(String),
      });
      expect(await linkedAt(ama.body.user.id as string)).toEqual([{ email_at_link: 'ama@xn--f9dt7l.test' }]);

      const before = await counts();
      const again = await signIn('github', 'ama');
      expect({ status: again.status, body: again.body as unknown }).toEqual({
        status: 409,
        body: expect.objectContaining({
          code: 'oidc_account_exists',
          provider: 'github',
          ways_in: ['google'],
        }),
      });
      expect(await counts()).toEqual(before);
    });
  });

  describe('an address an invite vouched for, on an instance that sends no mail', () => {
    let ownerAccount = { id: '', token: '' };
    beforeAll(async () => {
      await freshInstance();
      ownerAccount = await owner();
    });

    const vouchedSignUp = async (email: string): Promise<{ id: string; token: string }> => {
      const res = await from(app)
        .post('/api/auth/local/register')
        .send({ email, password: PASSWORD, invite_token: await inviteTo(ownerAccount.token, email) })
        .expect(201);
      return { id: res.body.user.id as string, token: res.body.token as string };
    };
    const standingAt = async (email: string): Promise<unknown[]> =>
      (
        await db.query(
          `SELECT id, email_verified, email_vouched, hashed_password IS NOT NULL AS password
             FROM users WHERE lower(email) = $1 ORDER BY created_at`,
          [email],
        )
      ).rows;

    it('makes a Google account of its own through an invite at an address a vouched account holds, which joins, and while it holds the address password sign-in there reaches no account, the new one having no password', async () => {
      const squatter = await vouchedSignUp('ceo@example.com');
      google.add('ceo', { email: 'ceo@example.com' });
      const invite = await inviteTo(ownerAccount.token, 'ceo@example.com');
      const proven = await signIn('google', 'ceo', invite);
      expect({ status: proven.status, joined: typeof proven.body.joined_org_id }).toEqual({
        status: 200,
        joined: 'string',
      });
      const prover = proven.body.user.id as string;
      expect(await standingAt('ceo@example.com')).toEqual([
        { id: squatter.id, email_verified: false, email_vouched: true, password: true },
        { id: prover, email_verified: true, email_vouched: false, password: false },
      ]);
      expect((await me(proven.body.token as string)).sign_in.password).toBe(false);
      const login = await from(app)
        .post('/api/auth/local/login')
        .send({ email: 'ceo@example.com', password: PASSWORD });
      expect({ status: login.status, code: login.body.code }).toEqual({
        status: 401,
        code: 'invalid_credentials',
      });
    });

    const setPassword = (id: string, password: string): Promise<{ code: number; out: string }> =>
      new Promise((resolve) => {
        const child = execFile(
          process.execPath,
          ['-r', 'ts-node/register/transpile-only', 'src/scripts/set-password.cli.ts', id],
          { cwd: THIS_SERVICE, env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl } },
          (error, stdout, stderr) =>
            resolve({
              code: error ? Number((error as { code?: number }).code ?? 1) : 0,
              out: stdout + stderr,
            }),
        );
        child.stdin?.end(`${password}\n${password}\n`);
      });

    it('hands an account an invite only vouched for to the password sarati-set-password sets by its id, disconnecting Google and its agents and revoking its API keys with it, so none signs in again, and leaves a confirmed account’s Google connected', async () => {
      const squatter = await vouchedSignUp('cmo@example.com');
      const confirmed = await insertAccount(db, 'handover-confirmed', SSO_SECRET_KEY);
      google.add('cmo-squatter', { email: 'squatter.cmo@example.com' });
      google.add('handover-confirmed', { email: 'handover.confirmed@example.com' });
      for (const [token, login] of [
        [squatter.token, 'cmo-squatter'],
        [confirmed.session, 'handover-confirmed'],
      ] as const) {
        const flow = await begin('google', { path: '/api/auth/google/link/start', token });
        const linked = await finish(flow, login, { path: '/api/auth/google/link/complete', token });
        expect(linked.status).toBe(200);
      }
      const key = (
        await from(app)
          .post('/api/api-keys')
          .set('Authorization', `Bearer ${squatter.token}`)
          .send({ name: 'kept', scopes: ['workflow:read'] })
          .expect(201)
      ).body.key as string;
      const viaKey = () => from(app).get('/api/workflows').set('Authorization', `Bearer ${key}`);
      await viaKey().expect(200);
      // One agent signed in, with a live token, and one approval whose code no agent ever redeemed.
      await db.query(
        `WITH grants AS (
           INSERT INTO agent_grants (id, user_id, org_id, client_id, scopes, resource, redirect_uri, code_challenge, code_hash, code_expires_at, code_redeemed_at)
           SELECT gen_random_uuid(), $1, o.id, 'urn:handover', '["workflow:read"]', 'http://127.0.0.1/mcp', 'http://127.0.0.1/cb', 'challenge', g.code, now() + interval '1 hour', g.redeemed
             FROM organizations o, (VALUES ('handover', now()), ('handover-unredeemed', NULL)) g(code, redeemed)
            WHERE o.personal_owner_id = $1
           RETURNING id, code_redeemed_at)
         INSERT INTO agent_tokens (token_hash, grant_id, kind, expires_at)
         SELECT 'handover-refresh', id, 'refresh', now() + interval '1 hour' FROM grants WHERE code_redeemed_at IS NOT NULL`,
        [squatter.id],
      );
      expect((await signIn('google', 'cmo-squatter')).body.user.id).toBe(squatter.id);

      const handedTo = 'the-mailbox-owner-sets-this-one';
      const set = await setPassword(squatter.id, handedTo);
      expect({ code: set.code, lines: set.out.split('\n') }).toEqual({
        code: 0,
        lines: [
          `cmo@example.com is only vouched for by an invite, never proven. Setting its password hands it over: every provider connected to it and every agent signed in to it is disconnected, and every API key of it revoked, so the password you set is its only way in. If whoever asked didn't make this account, stop now and delete it instead: sarati-delete-account ${squatter.id}`,
          'New password for cmo@example.com (min 12 chars): Repeat it: ',
          `Password updated for cmo@example.com. Every session was signed out. Disconnected: ${GOOGLE_ISSUER}. Agents disconnected: 1. API keys revoked: 1.`,
          '',
        ],
      });
      const viaGoogle = await signIn('google', 'cmo-squatter');
      expect({ status: viaGoogle.status, code: viaGoogle.body.code }).toEqual({
        status: 403,
        code: 'signup_closed',
      });
      await viaKey().expect(401);
      expect((await db.query('SELECT 1 FROM agent_grants WHERE user_id = $1', [squatter.id])).rowCount).toBe(
        0,
      );
      const login = await from(app)
        .post('/api/auth/local/login')
        .send({ email: 'cmo@example.com', password: handedTo })
        .expect(200);
      expect(login.body.user.id).toBe(squatter.id);
      expect(
        (
          await db.query(
            `SELECT payload FROM domain_events WHERE type = 'user.identity_unlinked' AND subject_id = $1`,
            [squatter.id],
          )
        ).rows,
      ).toEqual([{ payload: { issuer: GOOGLE_ISSUER, via: 'operator' } }]);

      const kept = await setPassword(confirmed.id, handedTo);
      expect({ code: kept.code, last: kept.out.split('\n').at(-2) }).toEqual({
        code: 0,
        last: `Password updated for ${confirmed.email}. Every session was signed out.`,
      });
      expect((await signIn('google', 'handover-confirmed')).body.user.id).toBe(confirmed.id);
    }, 60_000);

    const holdingsOf = async (id: string): Promise<unknown[]> =>
      (
        await db.query(
          `SELECT u.hashed_password, u.email_verified, u.email_vouched,
                  ARRAY(SELECT s.id::text FROM auth_sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL ORDER BY 1) AS sessions,
                  ARRAY(SELECT i.subject FROM user_identities i WHERE i.user_id = u.id ORDER BY 1) AS identities,
                  (SELECT count(*)::int FROM domain_events e WHERE e.subject_id = u.id::text AND e.type = 'user.password_changed') AS changes
             FROM users u WHERE u.id = $1`,
          [id],
        )
      ).rows;
    const overriddenRefusal = (email: string, id: string, ways: string): string =>
      `Another account holds ${email} confirmed, so password sign-in there doesn't reach this one, which an invite only vouched for, and a password would be no way in. Nothing was changed. It signs in with ${ways}. To remove it instead: sarati-delete-account ${id}\n`;

    it("sets no password by the id of an account an invite only vouched for while another account holds its address confirmed, since password sign-in there doesn't reach this one: its Google still signs it in and its sessions stay", async () => {
      const vouched = await vouchedSignUp('cpo@example.com');
      google.add('cpo-own', { email: 'cpo.own@example.com' });
      const flow = await begin('google', { path: '/api/auth/google/link/start', token: vouched.token });
      const linked = await finish(flow, 'cpo-own', {
        path: '/api/auth/google/link/complete',
        token: vouched.token,
      });
      expect(linked.status).toBe(200);
      google.add('cpo', { email: 'cpo@example.com' });
      const proven = await signIn('google', 'cpo', await inviteTo(ownerAccount.token, 'cpo@example.com'));
      expect(proven.status).toBe(200);
      const before = await holdingsOf(vouched.id);

      expect(await setPassword(vouched.id, 'a-password-that-signs-in-nowhere')).toEqual({
        code: 1,
        out: overriddenRefusal('cpo@example.com', vouched.id, GOOGLE_ISSUER),
      });
      expect(await holdingsOf(vouched.id)).toEqual(before);
      expect((await me(vouched.token)).user.id).toBe(vouched.id);
      expect((await signIn('google', 'cpo-own')).body.user.id).toBe(vouched.id);
    }, 60_000);

    it('judges the id sarati-set-password was given under the admission lock and its row, so an account confirming the address while the password waits to be written leaves it unwritten and the account as it was', async () => {
      const vouched = await vouchedSignUp('cro@example.com');
      const before = await holdingsOf(vouched.id);
      await side.query('SELECT pg_advisory_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
      let setting: Promise<{ code: number; out: string }> | undefined;
      try {
        const { rows: held } = await side.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        setting = setPassword(vouched.id, 'a-password-written-too-late');
        await waitingIn(db, /^SELECT pg_advisory_xact_lock\(\$1, 0\)$/, {
          behind: held[0]!.pid,
          withinMs: 30_000,
        });
        await insertAccount(side, 'cro-prover', SSO_SECRET_KEY, { email: 'cro@example.com' });
      } finally {
        await side.query('SELECT pg_advisory_unlock($1, 0)', [ADMISSION_LOCK_SPACE]);
      }
      expect(await setting).toEqual({
        code: 1,
        out: [
          `cro@example.com is only vouched for by an invite, never proven. Setting its password hands it over: every provider connected to it and every agent signed in to it is disconnected, and every API key of it revoked, so the password you set is its only way in. If whoever asked didn't make this account, stop now and delete it instead: sarati-delete-account ${vouched.id}`,
          `New password for cro@example.com (min 12 chars): Repeat it: ${overriddenRefusal('cro@example.com', vouched.id, 'nothing')}`,
        ].join('\n'),
      });
      expect(await holdingsOf(vouched.id)).toEqual(before);
      expect((await me(vouched.token)).user.id).toBe(vouched.id);
    }, 60_000);

    it('judges the invite a Google sign-in of a vouched account carries under the admission lock, so an account confirming the address while it waits leaves the accept refused invite_needs_confirmed_email', async () => {
      const vouched = await vouchedSignUp('cfo@example.com');
      const other = google.add('cfo-elsewhere', { email: 'cfo.elsewhere@example.com' });
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
        [vouched.id, GOOGLE_ISSUER, other.sub, other.email],
      );
      const invite = await inviteTo(ownerAccount.token, 'cfo@example.com');
      const flow = await begin('google', { body: { invite_token: invite } });
      await side.query('SELECT pg_advisory_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
      let signingIn: Promise<request.Response> | undefined;
      try {
        const { rows: held } = await side.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const waited = probes.queuedBehind(
          /^SELECT pg_advisory_xact_lock\(\$1, 0\)$/,
          (params) => params[0] === ADMISSION_LOCK_SPACE,
          held[0]!.pid,
        );
        signingIn = finish(flow, 'cfo-elsewhere');
        await waited;
        await insertAccount(side, 'cfo-prover', SSO_SECRET_KEY, { email: 'cfo@example.com' });
      } finally {
        await side.query('SELECT pg_advisory_unlock($1, 0)', [ADMISSION_LOCK_SPACE]);
      }
      const refused = await signingIn;
      expect({ status: refused.status, code: refused.body.code }).toEqual({
        status: 403,
        code: 'invite_needs_confirmed_email',
      });
      expect(
        (
          await db.query(
            `SELECT i.accepted_at, m.id AS member FROM org_invites i
               LEFT JOIN org_members m ON m.org_id = i.org_id AND m.user_id = $2
              WHERE i.token = $1`,
            [invite, vouched.id],
          )
        ).rows,
      ).toEqual([{ accepted_at: null, member: null }]);
    });
  });

  describe('connecting and disconnecting', () => {
    let ownerAccount = { id: '', token: '' };
    let mail: MailCatcher;
    beforeAll(async () => {
      mail = catcher = await startMailCatcher();
      await freshInstance({
        ...providersEnv(),
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(mail.port),
        EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
      });
      ownerAccount = await owner();
    });

    const addressOf = async (id: string): Promise<unknown> =>
      (await db.query(`SELECT email, email_verified FROM users WHERE id = $1`, [id])).rows[0];

    it('connects Google to a password account once its session confirmed it is them, emails the account, and the next Google sign-in lands in it at its own address', async () => {
      const stale = await sessionFor(db, ownerAccount.id, SSO_SECRET_KEY, { verifiedAgoMs: 11 * 60_000 });
      const refused = await from(app)
        .post('/api/auth/google/link/start')
        .set('Authorization', `Bearer ${stale}`)
        .send({ binding_hash: newBinding().bindingHash, current_password: PASSWORD });
      expect({ status: refused.status, code: refused.body.code }).toEqual({
        status: 403,
        code: 'reauth_required',
      });
      const flow = await begin('google', { path: '/api/auth/google/link/start', token: ownerAccount.token });
      expect(flow.authorizeUrl.searchParams.get('prompt')).toBe('select_account');
      const linked = await finish(flow, 'ada', {
        path: '/api/auth/google/link/complete',
        token: ownerAccount.token,
      });
      expect(linked.body).toEqual({ connected: true, email: 'ada@example.com' });
      const notice = await mail.to('owner@example.com', 'Google was connected to your Sarati account');
      expect(notice.text).toContain('You can now sign in to Sarati with Google as ada@example.com.');

      const again = await signIn('google', 'ada');
      expect(again.body.user).toMatchObject({ id: ownerAccount.id, email: 'owner@example.com' });
      expect(await addressOf(ownerAccount.id)).toEqual({ email: 'owner@example.com', email_verified: true });
    });

    it('connects a second provider to an account without a password once it confirmed it is them, and refuses a stale session', async () => {
      const id = ownerAccount.id;
      await db.query(`UPDATE users SET hashed_password = NULL WHERE id = $1`, [id]);
      const stale = await sessionFor(db, id, SSO_SECRET_KEY, {
        via: { method: 'oidc', idp: GOOGLE_ISSUER },
        verifiedAgoMs: 11 * 60_000,
      });
      const refused = await from(app)
        .post('/api/auth/github/link/start')
        .set('Authorization', `Bearer ${stale}`)
        .send({ binding_hash: newBinding().bindingHash });
      expect({ status: refused.status, code: refused.body.code }).toEqual({
        status: 403,
        code: 'reauth_required',
      });

      const fresh = await sessionFor(db, id, SSO_SECRET_KEY, { via: { method: 'oidc', idp: GOOGLE_ISSUER } });
      const flow = await begin('github', { path: '/api/auth/github/link/start', token: fresh });
      const linked = await finish(flow, 'octo', { path: '/api/auth/github/link/complete', token: fresh });
      expect(linked.body).toEqual({ connected: true, email: 'octo@example.com' });
      expect((await me(fresh)).sign_in).toEqual({
        password: false,
        providers: {
          google: { connected: true, email: 'ada@example.com' },
          github: { connected: true, email: 'octo@example.com' },
        },
        two_step: { on: false, backup_codes_left: 0 },
      });
      await mail.to('owner@example.com', 'GitHub was connected to your Sarati account');

      for (const [provider, login] of [
        ['github', 'octo'],
        ['google', 'ada'],
      ] as const) {
        const signedIn = await signIn(provider, login);
        expect(signedIn.body.user).toMatchObject({ id, email: 'owner@example.com' });
      }
      expect(await addressOf(id)).toEqual({ email: 'owner@example.com', email_verified: true });
    });

    it('confirms it is you through GitHub, and refuses a GitHub account that is not this one', async () => {
      const id = ownerAccount.id;
      const stale = await sessionFor(db, id, SSO_SECRET_KEY, {
        via: { method: 'oidc', idp: GITHUB_ISSUER },
        verifiedAgoMs: 11 * 60_000,
      });
      const flow = await begin('github', { path: '/api/auth/github/reverify/start', token: stale });
      const confirmed = await finish(flow, 'octo', {
        path: '/api/auth/github/reverify/complete',
        token: stale,
      });
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.token).toEqual(expect.any(String));
      const other = await begin('github', { path: '/api/auth/github/reverify/start', token: stale });
      github.add('someone-else', [
        { email: 'else@example.com', primary: true, verified: true, visibility: null },
      ]);
      const mismatch = await finish(other, 'someone-else', {
        path: '/api/auth/github/reverify/complete',
        token: stale,
      });
      expect(mismatch.body.code).toBe('oidc_identity_mismatch');
    });

    it('disconnects one provider only once the caller confirmed it is them, while another remains, and never the last way in', async () => {
      const stale = await sessionFor(db, ownerAccount.id, SSO_SECRET_KEY, {
        via: { method: 'oidc', idp: GOOGLE_ISSUER },
        verifiedAgoMs: 11 * 60_000,
      });
      const unconfirmed = await from(app)
        .delete('/api/auth/github/link')
        .set('Authorization', `Bearer ${stale}`);
      expect({ status: unconfirmed.status, code: unconfirmed.body.code }).toEqual({
        status: 403,
        code: 'reauth_required',
      });
      const token = await sessionFor(db, ownerAccount.id, SSO_SECRET_KEY, {
        via: { method: 'oidc', idp: GOOGLE_ISSUER },
      });
      const disconnected = await from(app)
        .delete('/api/auth/github/link')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      const kept = disconnected.body.token as string;
      const notice = await mail.to('owner@example.com', 'GitHub was disconnected from your Sarati account');
      expect(notice.text).toContain('You can no longer sign in to Sarati with GitHub');
      const last = await from(app).delete('/api/auth/google/link').set('Authorization', `Bearer ${kept}`);
      expect({ status: last.status, code: last.body.code }).toEqual({
        status: 409,
        code: 'oidc_last_sign_in_method',
      });
      const notLinked = await from(app)
        .delete('/api/auth/github/link')
        .set('Authorization', `Bearer ${kept}`);
      expect(notLinked.body.code).toBe('oidc_not_linked');
    });

    it('emails an address an invite vouched for, while no account has confirmed it, when Google is connected or disconnected, and an overridden one or a Clerk placeholder neither', async () => {
      const connectAndDisconnect = async (label: string, account: { session: string }): Promise<void> => {
        google.add(label, { email: `${label}@example.com` });
        const flow = await begin('google', { path: '/api/auth/google/link/start', token: account.session });
        const linked = await finish(flow, label, {
          path: '/api/auth/google/link/complete',
          token: account.session,
        });
        expect(linked.body).toEqual({ connected: true, email: `${label}@example.com` });
        await from(app)
          .delete('/api/auth/google/link')
          .set('Authorization', `Bearer ${account.session}`)
          .expect(200);
      };
      const connected = 'Google was connected to your Sarati account';
      const disconnected = 'Google was disconnected from your Sarati account';

      const vouched = await insertAccount(db, 'notices-vouched', SSO_SECRET_KEY, { vouched: true });
      await connectAndDisconnect('notices-vouched', vouched);
      await mail.to(vouched.email, connected);
      await mail.to(vouched.email, disconnected);

      const overridden = await insertAccount(db, 'notices-overridden', SSO_SECRET_KEY, { vouched: true });
      await insertAccount(db, 'notices-prover', SSO_SECRET_KEY, { email: overridden.email });
      const placeholder = await insertAccount(db, 'notices-placeholder', SSO_SECRET_KEY, {
        email: 'user_placeholdernotices001@users.clerk.local',
      });
      for (const [label, account] of [
        ['notices-overridden', overridden],
        ['notices-placeholder', placeholder],
      ] as const) {
        await connectAndDisconnect(label, account);
        for (const subject of [connected, disconnected]) {
          await expect(mail.to(account.email, subject, 1_000)).rejects.toThrow('reached the mail catcher');
        }
      }
    });

    it('counts only an identity at a provider this instance still offers as another way in', async () => {
      const { id } = await insertAccount(db, 'retired', SSO_SECRET_KEY);
      await db.query(`UPDATE users SET hashed_password = NULL WHERE id = $1`, [id]);
      for (const issuer of [GOOGLE_ISSUER, 'https://idp.retired.example']) {
        await db.query(
          `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES (gen_random_uuid(), $1, $2, $3, NULL)`,
          [id, issuer, `retired-${randomUUID()}`],
        );
      }
      const token = await sessionFor(db, id, SSO_SECRET_KEY, { via: { method: 'oidc', idp: GOOGLE_ISSUER } });
      const last = await from(app).delete('/api/auth/google/link').set('Authorization', `Bearer ${token}`);
      expect({ status: last.status, code: last.body.code }).toEqual({
        status: 409,
        code: 'oidc_last_sign_in_method',
      });
      const kept = await db.query(`SELECT issuer FROM user_identities WHERE user_id = $1 ORDER BY issuer`, [
        id,
      ]);
      expect(kept.rows).toEqual([{ issuer: GOOGLE_ISSUER }, { issuer: 'https://idp.retired.example' }]);
    });

    it('resets the password of an account that signs in only through GitHub by an emailed code, which is then a way in, so GitHub can go', async () => {
      const solo = await insertAccount(db, 'github-only', SSO_SECRET_KEY);
      await db.query(`UPDATE users SET hashed_password = NULL WHERE id = $1`, [solo.id]);
      const octocat = github.add('solo-octo', [
        { email: solo.email, primary: true, verified: true, visibility: null },
      ]);
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
        [solo.id, GITHUB_ISSUER, String(octocat.id), solo.email],
      );
      const signedIn = await signIn('github', 'solo-octo');
      expect(signedIn.status).toBe(200);
      const viaGithub = signedIn.body.token as string;
      const last = await from(app)
        .delete('/api/auth/github/link')
        .set('Authorization', `Bearer ${viaGithub}`);
      expect({ status: last.status, code: last.body.code }).toEqual({
        status: 409,
        code: 'oidc_last_sign_in_method',
      });

      const asked = await from(app)
        .post('/api/auth/local/password-reset')
        .send({ email: solo.email })
        .expect(202);
      const code = codeIn(await mail.to(solo.email, RESET_CODE_SUBJECT));
      const reset = await from(app)
        .post('/api/auth/local/password-reset/complete')
        .send({ challenge_id: asked.body.challenge_id, code, new_password: 'a-first-passphrase-of-its-own' })
        .expect(200);
      await from(app).get('/api/auth/me').set('Authorization', `Bearer ${viaGithub}`).expect(401);

      const token = reset.body.token as string;
      expect((await me(token)).sign_in).toEqual({
        password: true,
        providers: {
          google: { connected: false, email: null },
          github: { connected: true, email: solo.email },
        },
        two_step: { on: false, backup_codes_left: 0 },
      });
      await from(app)
        .post('/api/auth/local/login')
        .send({ email: solo.email, password: 'a-first-passphrase-of-its-own' })
        .expect(200);
      await from(app).delete('/api/auth/github/link').set('Authorization', `Bearer ${token}`).expect(200);
    });

    it('ends every other session the provider opened once it is disconnected, on its next request and its refresh, and keeps the rest', async () => {
      const account = await insertAccount(db, 'ender', SSO_SECRET_KEY);
      const octocat = github.add(`ender-${randomUUID().slice(0, 8)}`, [
        { email: `${account.email}`, primary: true, verified: true, visibility: null },
      ]);
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
        [account.id, GITHUB_ISSUER, String(octocat.id), account.email],
      );
      const elsewhere = await signIn('github', octocat.login);
      const here = await signIn('github', octocat.login);
      expect([elsewhere.status, here.status]).toEqual([200, 200]);

      const disconnected = await from(app)
        .delete('/api/auth/github/link')
        .set('Authorization', `Bearer ${here.body.token as string}`)
        .expect(200);
      await mail.to(account.email, 'GitHub was disconnected from your Sarati account');

      const meWith = (token: string) => from(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
      expect((await meWith(elsewhere.body.token as string)).status).toBe(401);
      const refreshed = await from(app)
        .post('/api/auth/session/refresh')
        .set('Cookie', `sarati_refresh=${refreshCookieOf(elsewhere)}`)
        .set(SAME_SITE);
      expect(refreshed.status).toBe(401);
      expect((await meWith(disconnected.body.token as string)).status).toBe(200);
      expect((await meWith(account.session)).status).toBe(200);
      const ended = await db.query(
        `SELECT method, idp, revoked_reason FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NOT NULL`,
        [account.id],
      );
      expect(ended.rows).toEqual([
        { method: 'oidc', idp: GITHUB_ISSUER, revoked_reason: 'provider_disconnected' },
      ]);
    });

    /** How many other connections hold (`granted`) or wait for the admission lock. */
    const onAdmission = async (granted: boolean): Promise<number> => {
      const { rows } = await side.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND classid = $1 AND objid = 0 AND granted = $2 AND pid <> pg_backend_pid()
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        [ADMISSION_LOCK_SPACE, granted],
      );
      return rows[0]!.n;
    };

    const waitForAdmission = async (count: number): Promise<void> => {
      for (let i = 0; i < 200 && (await onAdmission(false)) < count; i++) await pause(25);
      expect(await onAdmission(false)).toBe(count);
    };

    /** A password-less account holding a Google identity, a fresh session of it, and a GitHub account it may connect. */
    async function googleOnly(label: string): Promise<{ id: string; token: string; octocat: string }> {
      const account = await insertAccount(db, label, SSO_SECRET_KEY);
      await db.query(`UPDATE users SET hashed_password = NULL WHERE id = $1`, [account.id]);
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES (gen_random_uuid(), $1, $2, $3, NULL)`,
        [account.id, GOOGLE_ISSUER, `${label}-${randomUUID()}`],
      );
      const octocat = github.add(`${label}-${randomUUID().slice(0, 8)}`, [
        { email: `${label}.gh@example.com`, primary: true, verified: true, visibility: null },
      ]).login;
      const token = await sessionFor(db, account.id, SSO_SECRET_KEY, {
        via: { method: 'oidc', idp: GOOGLE_ISSUER },
      });
      return { id: account.id, token, octocat };
    }

    /** Settle `send`, sent while the side connection holds what `hold` takes; whether, while it waited, it waited for or held the admission lock. */
    async function heldUp(
      hold: string,
      params: unknown[],
      send: () => Promise<request.Response>,
    ): Promise<{ status: number; waitingForAdmission: number; holdingAdmission: number }> {
      await side.query('BEGIN');
      let settled: Promise<request.Response> | undefined;
      try {
        await side.query(hold, params);
        settled = send();
        await probes.lockWaiters(1);
        const waitingForAdmission = await onAdmission(false);
        const holdingAdmission = await onAdmission(true);
        await side.query('COMMIT');
        return { status: (await settled).status, waitingForAdmission, holdingAdmission };
      } catch (err) {
        await side.query('ROLLBACK');
        await settled;
        throw err;
      }
    }

    const HOLD_ADMISSION = 'SELECT pg_advisory_xact_lock($1, 0)';
    const HOLD_ACCOUNT = 'SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE';

    it('connects and disconnects only once it holds the admission lock and then the account’s row', async () => {
      const disconnecting = await googleOnly('unlock');
      const connect = async () =>
        finish(
          await begin('github', { path: '/api/auth/github/link/start', token: disconnecting.token }),
          disconnecting.octocat,
          { path: '/api/auth/github/link/complete', token: disconnecting.token },
        );
      const disconnect = () =>
        from(app)
          .delete('/api/auth/google/link')
          .set('Authorization', `Bearer ${disconnecting.token}`)
          .then((res) => {
            disconnecting.token = res.body.token as string;
            return res;
          });

      for (const [name, send, status] of [
        ['connect', connect, 200],
        ['disconnect', disconnect, 200],
      ] as const) {
        expect({ name, ...(await heldUp(HOLD_ADMISSION, [ADMISSION_LOCK_SPACE], send)) }).toEqual({
          name,
          status,
          waitingForAdmission: 1,
          holdingAdmission: 0,
        });
        await db.query(`DELETE FROM user_identities WHERE user_id = $1 AND issuer = $2`, [
          disconnecting.id,
          name === 'connect' ? GITHUB_ISSUER : GOOGLE_ISSUER,
        ]);
        await db.query(
          `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link)
           SELECT gen_random_uuid(), $1, $2, $3, NULL WHERE $4`,
          [disconnecting.id, GOOGLE_ISSUER, `unlock-${randomUUID()}`, name === 'disconnect'],
        );
        expect({ name, ...(await heldUp(HOLD_ACCOUNT, [disconnecting.id], send)) }).toEqual({
          name,
          status,
          waitingForAdmission: 0,
          holdingAdmission: 1,
        });
      }
    });

    it('lets a connect and a disconnect take turns, so the account always keeps a way in', async () => {
      for (const disconnectFirst of [false, true]) {
        const racer = await googleOnly(`turns-${String(disconnectFirst)}`);
        const flow = await begin('github', { path: '/api/auth/github/link/start', token: racer.token });
        const connect = () =>
          finish(flow, racer.octocat, { path: '/api/auth/github/link/complete', token: racer.token });
        const disconnect = () =>
          from(app)
            .delete('/api/auth/google/link')
            .set('Authorization', `Bearer ${racer.token}`)
            .then((res) => res);
        const [first, second] = disconnectFirst ? [disconnect, connect] : [connect, disconnect];

        await side.query('SELECT pg_advisory_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
        let settled: Array<Promise<request.Response>> = [];
        try {
          settled = [first()];
          await waitForAdmission(1);
          settled.push(second());
          await waitForAdmission(2);
        } finally {
          await side.query('SELECT pg_advisory_unlock($1, 0)', [ADMISSION_LOCK_SPACE]);
        }
        const [firstRes, secondRes] = await Promise.all(settled);
        const [connected, disconnected] = disconnectFirst ? [secondRes!, firstRes!] : [firstRes!, secondRes!];
        const left = await db.query(`SELECT issuer FROM user_identities WHERE user_id = $1 ORDER BY issuer`, [
          racer.id,
        ]);
        expect({
          connected: connected.status,
          disconnected: disconnected.status,
          left: left.rows.map((row: { issuer: string }) => row.issuer),
        }).toEqual(
          disconnectFirst
            ? { connected: 200, disconnected: 409, left: [GOOGLE_ISSUER, GITHUB_ISSUER] }
            : { connected: 200, disconnected: 200, left: [GITHUB_ISSUER] },
        );
      }
    });

    it('lets two disconnects of an account’s last two ways in take turns, so one is refused and a way in remains', async () => {
      const { id } = await insertAccount(db, 'racer', SSO_SECRET_KEY);
      await db.query(`UPDATE users SET hashed_password = NULL WHERE id = $1`, [id]);
      for (const issuer of [GOOGLE_ISSUER, GITHUB_ISSUER]) {
        await db.query(
          `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES (gen_random_uuid(), $1, $2, $3, NULL)`,
          [id, issuer, `racer-${randomUUID()}`],
        );
      }
      // Each from a session its own provider opened, which the other disconnect leaves alone.
      const [google, github] = await Promise.all(
        [GOOGLE_ISSUER, GITHUB_ISSUER].map((issuer) =>
          sessionFor(db, id, SSO_SECRET_KEY, { via: { method: 'oidc', idp: issuer } }),
        ),
      );

      await side.query('BEGIN');
      await side.query('LOCK TABLE user_identities IN SHARE MODE');
      let both: Promise<request.Response[]>;
      try {
        both = Promise.all(
          Object.entries({ google, github }).map(([provider, token]) =>
            from(app)
              .delete(`/api/auth/${provider}/link`)
              .set('Authorization', `Bearer ${token}`)
              .then((res) => res),
          ),
        );
        await probes.lockWaiters(2);
      } finally {
        await side.query('COMMIT');
      }
      const answers = (await both).map((res) => res.status).sort();
      expect(answers).toEqual([200, 409]);
      const left = await db.query(`SELECT 1 FROM user_identities WHERE user_id = $1`, [id]);
      expect(left.rows).toHaveLength(1);
    });
  });

  describe('a sign-in racing a disconnect of its provider, or given up on by its tab', () => {
    let idp: RealIdp;
    let inviter: Account;

    beforeAll(async () => {
      idp = await startRealIdp({ redirectUri: REDIRECT_URI, accounts: {} });
      await freshInstance({
        ...providersEnv(),
        OIDC_ISSUER: idp.issuer,
        OIDC_CLIENT_ID: idp.clientId,
        OIDC_CLIENT_SECRET: idp.clientSecret,
        LOCAL_AUTH_ENABLED: 'true',
      });
      inviter = await insertAccount(db, 'inviter', SSO_SECRET_KEY);
    }, 30_000);

    afterAll(async () => {
      await idp?.stop();
    });

    interface Answered {
      address: string;
      state: string;
      binding: string;
      complete: () => Promise<request.Response>;
    }

    /** A sign-in through `door` as the identity `subject`, carrying `inviteToken` if given, answered by the provider and ready to complete. */
    async function answered(
      door: 'github' | 'oidc',
      subject: string,
      inviteToken: string | undefined,
    ): Promise<Answered> {
      const address = clientAddress();
      const { binding, bindingHash } = newBinding();
      const started = await from(app, address)
        .post(`/api/auth/${door}/start`)
        .send({ binding_hash: bindingHash, invite_token: inviteToken })
        .expect(200);
      const authorizeUrl = started.body.authorize_url as string;
      const back =
        door === 'github'
          ? await github.authorize(authorizeUrl, subject)
          : await new OidcBrowser().authorize(authorizeUrl, REDIRECT_URI, subject);
      const read = (name: 'code' | 'state' | 'iss') =>
        back instanceof URLSearchParams ? back.get(name) : back[name];
      const answer = {
        code: read('code'),
        state: read('state'),
        binding,
        ...(read('iss') ? { iss: read('iss') } : {}),
      };
      return {
        address,
        state: answer.state!,
        binding,
        complete: () =>
          from(app, address)
            .post(`/api/auth/${door}/complete`)
            .send(answer)
            .then((res) => res),
      };
    }

    const connect = (userId: string, issuer: string, subject: string, email: string | null) =>
      db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
        [userId, issuer, subject, email],
      );

    /** An account and its sign-in through `door` carrying an invite: by GitHub with a password beside it, invited at its address unless `invited` is false, or by single sign-on with none, GitHub its other way in, its provider confirming another address, which the invite was sent to. */
    async function invitee(
      door: 'github' | 'oidc',
      label: string,
      invited = true,
    ): Promise<Answered & { account: Account; issuer: string; moved: string }> {
      const account = await insertAccount(db, label, SSO_SECRET_KEY);
      const octocat = github.add(`${label}-${randomUUID().slice(0, 8)}`, [
        { email: account.email, primary: true, verified: true, visibility: null },
      ]);
      await connect(account.id, GITHUB_ISSUER, String(octocat.id), account.email);
      if (door === 'github') {
        const invite = invited ? await inviteTo(inviter.session, account.email) : undefined;
        const signingIn = await answered('github', octocat.login, invite);
        return { account, issuer: GITHUB_ISSUER, moved: account.email, ...signingIn };
      }
      await db.query(`UPDATE users SET hashed_password = NULL WHERE id = $1`, [account.id]);
      const subject = `sub-${label}`;
      const moved = `moved-${label}@example.com`;
      idp.setAccounts({ [subject]: { email: moved, email_verified: true } });
      await connect(account.id, idp.issuer, subject, account.email);
      const invite = await inviteTo(inviter.session, moved);
      return { account, issuer: idp.issuer, moved, ...(await answered('oidc', subject, invite)) };
    }

    const disconnect = (door: 'github' | 'oidc', account: Account) =>
      from(app)
        .delete(`/api/auth/${door}/link`)
        .set('Authorization', `Bearer ${account.session}`)
        .then((res) => res);

    /** What a sign-in through `issuer` left on `account`: its live sessions there, the identity, the invite it carried, its address and whether it was moved. */
    const leftOn = async (account: Account, issuer: string) => ({
      liveSessions: (
        await db.query(`SELECT 1 FROM auth_sessions WHERE user_id = $1 AND idp = $2 AND revoked_at IS NULL`, [
          account.id,
          issuer,
        ])
      ).rows.length,
      identities: (
        await db.query(`SELECT 1 FROM user_identities WHERE user_id = $1 AND issuer = $2`, [
          account.id,
          issuer,
        ])
      ).rows.length,
      memberships: (
        await db.query<{ role: string }>(
          `SELECT m.role FROM org_members m JOIN organizations o ON o.id = m.org_id
            WHERE m.user_id = $1 AND NOT o.is_personal`,
          [account.id],
        )
      ).rows.map((row) => row.role),
      email: (await db.query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [account.id]))
        .rows[0]!.email,
      emailChanged: (
        await db.query(`SELECT 1 FROM domain_events WHERE subject_id = $1 AND type = 'user.email_changed'`, [
          account.id,
        ])
      ).rows.length,
    });

    const sessionIdOf = (token: string): string =>
      (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sid: string }).sid;

    it('opens no session and writes nothing it judged, no address and no invite, for a sign-in through a provider disconnected while it signed in, whichever lock it waited at', async () => {
      for (const [door, parked, invited] of [
        ['github', 'sign-in', false],
        ['github', 'event', true],
        ['oidc', 'event', true],
        ['oidc', 'account', true],
      ] as const) {
        const signingIn = await invitee(door, `mid-${door}-${parked}`, invited);
        const { account } = signingIn;
        const opening =
          parked === 'sign-in'
            ? probes.holdQuery(/SELECT u\.hashed_password FROM users u .* FOR SHARE$/s)
            : null;
        const signInWaitsAt = invited ? /pg_advisory_xact_lock/ : /FOR SHARE$/;

        await side.query('BEGIN');
        let settled: Array<Promise<request.Response>> = [];
        try {
          if (parked === 'account') {
            await side.query('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [account.id]);
            settled = [disconnect(door, account)];
            await waitingIn(db, /FOR NO KEY UPDATE/);
          } else {
            const early = opening ? signingIn.complete() : null;
            if (opening) await opening.arrived;
            await side.query('LOCK TABLE domain_events IN SHARE MODE');
            settled = [disconnect(door, account)];
            await waitingIn(db, /INSERT INTO "domain_events"/);
            opening?.release();
            if (early) settled.push(early);
          }
          if (settled.length === 1) settled.push(signingIn.complete());
          await waitingIn(db, signInWaitsAt);
        } finally {
          await side.query('COMMIT');
          opening?.restore();
        }
        const [unlinked, signedIn] = await Promise.all(settled);
        expect({
          door,
          parked,
          unlinked: unlinked!.status,
          signedIn: [signedIn!.status, signedIn!.body.code],
          ...(await leftOn(account, signingIn.issuer)),
        }).toEqual({
          door,
          parked,
          unlinked: 200,
          signedIn: [401, 'oidc_not_linked'],
          liveSessions: 0,
          identities: 0,
          memberships: [],
          email: account.email,
          emailChanged: 0,
        });
      }
    });

    it('ends the session of a sign-in that took the account’s row before a disconnect of its provider did, keeping what it did while still connected', async () => {
      const signingIn = await invitee('github', 'first');
      const { account } = signingIn;
      await side.query('BEGIN');
      let settled: Array<Promise<request.Response>> = [];
      try {
        await side.query('LOCK TABLE auth_sessions IN SHARE MODE');
        settled = [signingIn.complete()];
        await waitingIn(db, /INSERT INTO auth_sessions/);
        settled.push(disconnect('github', account));
        await waitingIn(db, /pg_advisory_xact_lock/);
      } finally {
        await side.query('COMMIT');
      }
      const [signedIn, unlinked] = await Promise.all(settled);
      const me = await from(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${signedIn!.body.token as string}`);
      const ended = await db.query<{ revoked_reason: string }>(
        `SELECT revoked_reason FROM auth_sessions WHERE user_id = $1 AND idp = $2`,
        [account.id, GITHUB_ISSUER],
      );
      expect({
        signedIn: signedIn!.status,
        unlinked: unlinked!.status,
        me: me.status,
        ended: ended.rows.map((row) => row.revoked_reason),
        ...(await leftOn(account, GITHUB_ISSUER)),
      }).toEqual({
        signedIn: 200,
        unlinked: 200,
        me: 401,
        ended: ['provider_disconnected'],
        liveSessions: 0,
        identities: 0,
        memberships: ['member'],
        email: account.email,
        emailChanged: 0,
      });
    });

    it('moves an account to its single sign-on provider’s address only with the session it opens, so a disconnect fired before that waits for it and then ends it', async () => {
      const signingIn = await invitee('oidc', 'moving');
      const { account } = signingIn;
      const opening = probes.holdQuery(/SELECT u\.hashed_password FROM users u .* FOR SHARE$/s);
      await side.query('BEGIN');
      let settled: Array<Promise<request.Response>> = [];
      let disconnectWaited: string[] = [];
      try {
        settled = [signingIn.complete()];
        await opening.arrived;
        await side.query('LOCK TABLE domain_events IN SHARE MODE');
        const { rows: admitted } = await db.query<{ pid: number }>(
          `SELECT pid FROM pg_locks
            WHERE locktype = 'advisory' AND classid = $1 AND objid = 0 AND granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          [ADMISSION_LOCK_SPACE],
        );
        expect(admitted).toHaveLength(1);
        const admissionWaited = probes.queuedBehind(
          /^SELECT pg_advisory_xact_lock\(\$1, 0\)$/,
          (params) => params[0] === ADMISSION_LOCK_SPACE,
          admitted[0]!.pid,
        );
        settled.push(disconnect('oidc', account));
        const disconnecting = await admissionWaited;
        const { rows: waiting } = await db.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        disconnectWaited = waiting.map((row) =>
          row.pid === disconnecting ? 'the admission lock' : `backend ${row.pid}`,
        );
        opening.release();
      } finally {
        await side.query('COMMIT');
        opening.restore();
      }
      const [signedIn, unlinked] = await Promise.all(settled);
      const me = await from(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${signedIn!.body.token as string}`);
      const ended = await db.query<{ revoked_reason: string }>(
        `SELECT revoked_reason FROM auth_sessions WHERE user_id = $1 AND idp = $2`,
        [account.id, signingIn.issuer],
      );
      expect({
        disconnectWaited,
        signedIn: [signedIn!.status, (signedIn!.body.user as { email?: string } | undefined)?.email],
        unlinked: unlinked!.status,
        me: me.status,
        ended: ended.rows.map((row) => row.revoked_reason),
        ...(await leftOn(account, signingIn.issuer)),
      }).toEqual({
        disconnectWaited: ['the admission lock'],
        signedIn: [200, signingIn.moved],
        unlinked: 200,
        me: 401,
        ended: ['provider_disconnected'],
        liveSessions: 0,
        identities: 0,
        memberships: ['member'],
        email: signingIn.moved,
        emailChanged: 1,
      });
    });

    const abandon = (flow: Answered, body: Record<string, unknown> = {}, door = 'github') =>
      from(app, flow.address)
        .post(`/api/auth/${door}/abandon`)
        .send({ state: flow.state, binding: flow.binding, ...body })
        .expect(204)
        .then((res) => res);

    it('ends the session a sign-in opened once its tab gives up on the answer, within 10 minutes whatever started since, only with the tab’s binding on its provider’s route, and keeps one the browser holds', async () => {
      const lost = await invitee('github', 'lost');
      const opened = await lost.complete();
      expect(opened.status).toBe(200);
      const held = await invitee('github', 'held');
      const token = opened.body.token as string;
      const meWith = () => from(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);

      await abandon(lost, { binding: newBinding().binding });
      await abandon(lost, {}, 'google');
      expect((await meWith()).status).toBe(200);
      await abandon(lost);
      expect((await meWith()).status).toBe(401);
      const refreshed = await from(app)
        .post('/api/auth/session/refresh')
        .set('Cookie', `sarati_refresh=${refreshCookieOf(opened)}`)
        .set(SAME_SITE);
      expect(refreshed.status).toBe(401);
      const ended = await db.query(`SELECT revoked_reason FROM auth_sessions WHERE id = $1`, [
        sessionIdOf(token),
      ]);
      expect(ended.rows).toEqual([{ revoked_reason: 'signed_out' }]);
      expect((await leftOn(lost.account, GITHUB_ISSUER)).memberships).toEqual(['member']);

      const kept = await held.complete();
      await abandon(held, { keep_session_id: sessionIdOf(kept.body.token as string) });
      await abandon(held);
      expect(
        (
          await from(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${kept.body.token as string}`)
        ).status,
      ).toBe(200);

      const spent = `SELECT 1 FROM oidc_login_states WHERE spent_at IS NOT NULL`;
      expect((await db.query(spent)).rows.length).toBeGreaterThan(0);
      await db.query(`UPDATE oidc_login_states SET spent_at = spent_at - interval '10 minutes 1 second'`);
      await invitee('github', 'later');
      expect((await db.query(spent)).rows).toEqual([]);
    });

    it('opens no session for a sign-in its tab gave up on before it was sent, or while it signed in, whichever takes the flow first', async () => {
      const early = await invitee('github', 'early');
      await abandon(early);
      const late = await early.complete();
      expect([late.status, late.body.code]).toEqual([400, 'oidc_state_invalid']);

      const opening = await invitee('github', 'opening');
      await side.query('BEGIN');
      let parked: Promise<request.Response>;
      try {
        await side.query('LOCK TABLE auth_sessions IN SHARE MODE');
        parked = opening.complete();
        await waitingIn(db, /INSERT INTO auth_sessions/);
        await abandon(opening);
      } finally {
        await side.query('COMMIT');
      }
      const refused = await parked;
      expect([refused.status, refused.body.code]).toEqual([400, 'oidc_state_invalid']);

      const recorded = await invitee('github', 'recorded');
      const holding = probes.holdQuery(/UPDATE oidc_login_states SET opened_session_id/, 'after');
      let finished: Promise<request.Response>;
      let givenUp: Promise<unknown>;
      try {
        finished = recorded.complete();
        await holding.arrived;
        givenUp = abandon(recorded);
        await waitingIn(db, /FROM oidc_login_states.*FOR UPDATE$/s);
      } finally {
        holding.restore();
      }
      await givenUp;
      expect((await finished).status).toBe(200);

      for (const flow of [early, opening, recorded]) {
        expect({ label: flow.account.email, ...(await leftOn(flow.account, GITHUB_ISSUER)) }).toEqual({
          label: flow.account.email,
          liveSessions: 0,
          identities: 1,
          memberships: flow === recorded ? ['member'] : [],
          email: flow.account.email,
          emailChanged: 0,
        });
      }
    });
  });

  describe('an account with single sign-on beside GitHub and no password', () => {
    let idp: RealIdp;

    beforeAll(async () => {
      catcher ??= await startMailCatcher();
      idp = await startRealIdp({ redirectUri: REDIRECT_URI, accounts: {} });
      await freshInstance({
        ...providersEnv(),
        OIDC_ISSUER: idp.issuer,
        OIDC_CLIENT_ID: idp.clientId,
        OIDC_CLIENT_SECRET: idp.clientSecret,
        LOCAL_AUTH_ENABLED: 'true',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(catcher.port),
        EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
      });
    }, 30_000);

    afterAll(async () => {
      await idp?.stop();
    });

    it('follows the identity provider while single sign-on is connected, even beside GitHub: no first password, and a reset emails how to sign in, until single sign-on is disconnected', async () => {
      const mixed = await insertAccount(db, 'sso-and-github', SSO_SECRET_KEY);
      await db.query(`UPDATE users SET hashed_password = NULL WHERE id = $1`, [mixed.id]);
      const octocat = github.add(`mixed-${randomUUID().slice(0, 8)}`, [
        { email: mixed.email, primary: true, verified: true, visibility: null },
      ]);
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link)
         VALUES (gen_random_uuid(), $1, $2, $3, $5), (gen_random_uuid(), $1, $4, $6, $5)`,
        [mixed.id, GITHUB_ISSUER, String(octocat.id), idp.issuer, mixed.email, `sub-${randomUUID()}`],
      );
      const signedIn = await signIn('github', octocat.login);
      expect(signedIn.status).toBe(200);
      const token = signedIn.body.token as string;
      expect((await me(token)).sign_in).toMatchObject({
        password: false,
        providers: { github: { connected: true }, oidc: { connected: true } },
      });
      const setPassword = (session: string) =>
        from(app)
          .post('/api/account/password')
          .set('Authorization', `Bearer ${session}`)
          .send({ new_password: 'a-first-passphrase-beside-both' });

      const refused = await setPassword(token);
      expect({ status: refused.status, code: refused.body.code }).toEqual({
        status: 409,
        code: 'password_follows_provider',
      });
      await from(app).post('/api/auth/local/password-reset').send({ email: mixed.email }).expect(202);
      const note = await catcher!.to(mixed.email, USE_PROVIDER_SUBJECT);
      expect(note.text).toContain('Sign in with single sign-on instead.');
      expect(
        catcher!.messages.filter((m) => m.to.includes(mixed.email) && m.subject === RESET_CODE_SUBJECT),
      ).toEqual([]);

      const disconnected = await from(app)
        .delete('/api/auth/oidc/link')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      await setPassword(disconnected.body.token as string).expect(200);
      await from(app)
        .post('/api/auth/local/login')
        .send({ email: mixed.email, password: 'a-first-passphrase-beside-both' })
        .expect(200);
    });
  });
});

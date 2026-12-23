import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { type INestApplication, Logger } from '@nestjs/common';
import { decodeJwt, SignJWT } from 'jose';
import { Client } from 'pg';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { LOCAL_ISSUER } from '../src/auth/sessions/access-token';
import { sessionFor } from './support/accounts';
import { hashPassword } from '../src/auth/local/password';
import { OidcBrowser } from './support/oidc-browser';
import { type IdpAccount, type RealIdp, startRealIdp } from './support/oidc-idp';
import { THIS_SERVICE } from './support/service-process';
import {
  REDIRECT_URI,
  SSO_SECRET_KEY,
  bootSsoApp,
  clientAddress,
  from,
  newBinding,
  snapshotEnv,
} from './support/sso-app';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const PASSWORD = 'a-long-enough-passphrase';

const ACCOUNTS: Record<string, IdpAccount> = {
  'sub-ada': { email: 'Ada@Example.com', email_verified: true, name: 'Ada Lovelace' },
  'sub-bob': { email: 'bob@example.com', email_verified: true, name: 'Bob' },
  'sub-jit': { email: 'jit@other.org', email_verified: false },
  'sub-carol': { email: 'carol.sso@example.com', email_verified: true, name: 'Carol' },
  'sub-dup': { email: 'dup@example.com', email_verified: true },
  'sub-legacy': { email: 'legacy@example.com', email_verified: true },
  'sub-fail': { email: 'fail@example.com', email_verified: true },
  'sub-late': { email: 'late@example.com', email_verified: true },
  'sub-race': { email: 'race@example.com', email_verified: true },
  'sub-pkce': { email: 'pkce@example.com', email_verified: true },
  'sub-noemail': { name: 'No Email' },
  'sub-unverified': { email: 'unverified@example.com', email_verified: false },
  'sub-outsider': { email: 'out@elsewhere.net', email_verified: true },
  'sub-member': { email: 'member@example.com', email_verified: true },
  'sub-stranger': { email: 'stranger@example.com', email_verified: true },
  'sub-quiet': { email: 'quiet@other.org', email_verified: false },
  'sub-kim': { email: 'kim.sso@example.com', email_verified: true },
  'sub-left-open': { email: 'left.open@example.com', email_verified: true },
  'sub-mallory': { email: 'ceo@corp.example', email_verified: false },
  'sub-ceo': { email: 'ceo@corp.example', email_verified: true, name: 'The CEO' },
  'sub-mallory-too': { email: 'cfo@corp.example', email_verified: false },
  'sub-prober': { email: 'ada@example.com', email_verified: false },
  'sub-prober-too': { email: 'nobody.yet@corp.example', email_verified: false },
  'sub-coo': { email: 'coo@corp.example', email_verified: true, name: 'The COO' },
  'sub-cto': { email: 'cto@corp.example', email_verified: true, name: 'The CTO' },
  'sub-early': { email: 'early@example.com', email_verified: true },
  'sub-clerk-person': { email: 'clerk.person@example.com', email_verified: true },
};

interface Started {
  binding: string;
  state: string;
  authorizeUrl: string;
  address: string;
}

/** Browser single sign-on end to end against oidc-provider, OpenID-certified, in its own process on loopback, its pages driven as a browser would. */
describe('single sign-on through a real OpenID provider (e2e, isolated DB)', () => {
  let idp: RealIdp;
  let app: INestApplication;
  let db: Client;
  let databaseUrl: string;
  let restoreEnv: () => void;
  let ownerToken = '';
  let ownerId = '';

  const ssoEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    OIDC_ISSUER: idp.issuer,
    OIDC_CLIENT_ID: idp.clientId,
    OIDC_CLIENT_SECRET: idp.clientSecret,
    ...extra,
  });

  async function reboot(env: Record<string, string>): Promise<void> {
    await app.close();
    app = await bootSsoApp(databaseUrl, env);
  }

  async function start(opts: { invite?: string; address?: string } = {}): Promise<Started> {
    const address = opts.address ?? clientAddress();
    const { binding, bindingHash } = newBinding();
    const res = await from(app, address)
      .post('/api/auth/oidc/start')
      .send({ binding_hash: bindingHash, ...(opts.invite ? { invite_token: opts.invite } : {}) })
      .expect(200);
    return {
      binding,
      state: res.body.state as string,
      authorizeUrl: res.body.authorize_url as string,
      address,
    };
  }

  async function authorize(
    flow: Started,
    login: string,
    browser = new OidcBrowser(),
  ): Promise<{ code: string; iss: string }> {
    const callback = await browser.authorize(flow.authorizeUrl, REDIRECT_URI, login);
    expect(callback.state).toBe(flow.state);
    expect(callback.code).toEqual(expect.any(String));
    return { code: callback.code!, iss: callback.iss! };
  }

  function complete(
    flow: Started,
    answer: { code: string; iss: string },
    path = '/api/auth/oidc/complete',
    token?: string,
  ) {
    const req = from(app, flow.address).post(path);
    if (token) void req.set('Authorization', `Bearer ${token}`);
    return req.send({ code: answer.code, state: flow.state, binding: flow.binding, iss: answer.iss });
  }

  async function signIn(login: string, opts: { invite?: string } = {}) {
    const flow = await start(opts);
    return complete(flow, await authorize(flow, login));
  }

  /** An authorization request straight to the provider, as another app on it would make. */
  async function directAuthorization(): Promise<{
    url: string;
    verifier: string;
    discovery: Record<string, string>;
  }> {
    const discovery = (await (
      await fetch(`${idp.issuer}/.well-known/openid-configuration`)
    ).json()) as Record<string, string>;
    const verifier = randomBytes(32).toString('base64url');
    const url = new URL(discovery.authorization_endpoint!);
    for (const [k, v] of Object.entries({
      response_type: 'code',
      client_id: idp.clientId,
      redirect_uri: REDIRECT_URI,
      scope: 'openid email',
      state: 'direct',
      nonce: 'direct-nonce',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })) {
      url.searchParams.set(k, v);
    }
    return { url: url.toString(), verifier, discovery };
  }

  async function count(sql: string, params: unknown[] = []): Promise<number> {
    const res = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) AS rows`, params);
    return res.rows[0]!.n;
  }

  /** Run an operator CLI against this instance's database: its stdout when it succeeds, its stderr when it fails. */
  function runCli(
    script: string,
    args: string[],
    opts: { issuer?: string; input?: string } = {},
  ): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', `src/scripts/${script}`, ...args],
        {
          cwd: THIS_SERVICE,
          env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl, OIDC_ISSUER: opts.issuer ?? idp.issuer },
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      child.on('close', (code) => resolve({ code: code ?? 1, out: code === 0 ? stdout : stderr }));
      child.stdin.end(opts.input ?? '');
    });
  }

  const rowsCreated = async (): Promise<number[]> =>
    Promise.all(
      ['users', 'user_identities', 'org_members', 'organizations'].map((t) => count(`SELECT 1 FROM ${t}`)),
    );

  async function passwordAccount(email: string): Promise<string> {
    const id = randomUUID();
    const org = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, hashed_password, created_at, updated_at) VALUES ($1, $2, $2, $3, now(), now())`,
      [id, email, await hashPassword(PASSWORD)],
    );
    await insertPersonalOrgs(db, { id: org, userId: id, name: email });
    return id;
  }

  async function invite(
    email: string,
    role = 'member',
  ): Promise<{ orgId: string; token: string; id: string }> {
    const org = await from(app)
      .post('/api/orgs')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: `Team ${randomBytes(3).toString('hex')}` })
      .expect(201);
    const orgId = org.body.id as string;
    const made = await from(app)
      .post(`/api/orgs/${orgId}/invites`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Org-Id', orgId)
      .send({ email, role })
      .expect(201);
    return { orgId, token: made.body.token as string, id: made.body.id as string };
  }

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    idp = await startRealIdp({ redirectUri: REDIRECT_URI, accounts: ACCOUNTS });
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    app = await bootSsoApp(databaseUrl, ssoEnv());
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await idp?.stop();
    restoreEnv();
  });

  describe('accounts', () => {
    it('reports single sign-on, password sign-in off by default, and an instance awaiting its first account', async () => {
      const res = await from(app).get('/api/auth/local/status').expect(200);
      expect(res.body).toEqual({
        enabled: false,
        awaiting_bootstrap: true,
        oidc: true,
        providers: ['oidc'],
        email_delivery: false,
        password_reset: false,
        open_signup: [],
        open_signup_narrowed: false,
        bot_check: null,
      });
    });

    it('creates the first account on the first sign-in — the owner of its own workspace — with a session that works at once', async () => {
      const log = jest.spyOn(Logger.prototype, 'log');
      let logged: string[] = [];
      const res = await signIn('sub-ada').finally(() => {
        logged = log.mock.calls.map((call) => String(call[0]));
        log.mockRestore();
      });
      expect(res.status).toBe(200);
      ownerToken = res.body.token as string;
      ownerId = res.body.user.id as string;
      expect(logged).toContain(`single sign-on account ${ownerId} created — the first on this instance`);
      expect(logged.join('\n')).not.toMatch(/ada@example\.com/i);
      expect(decodeJwt(ownerToken)).toMatchObject({
        iss: LOCAL_ISSUER,
        sub: ownerId,
        method: 'oidc',
        idp: idp.issuer,
        sid: expect.any(String),
      });
      expect(res.body.joined_org_id).toBeUndefined();

      const me = await from(app).get('/api/auth/me').set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(me.body.user).toEqual({ id: ownerId, email: 'ada@example.com', name: 'Ada Lovelace' });
      expect(me.body.sign_in).toEqual({
        password: false,
        providers: { oidc: { connected: true, email: 'ada@example.com' } },
        two_step: { on: false, backup_codes_left: 0 },
      });

      const user = await db.query(`SELECT hashed_password, clerk_user_id FROM users WHERE id = $1`, [
        ownerId,
      ]);
      expect(user.rows).toEqual([{ hashed_password: null, clerk_user_id: null }]);
      const identities = await db.query(
        `SELECT issuer, subject, email_at_link FROM user_identities WHERE user_id = $1`,
        [ownerId],
      );
      expect(identities.rows).toEqual([
        { issuer: idp.issuer, subject: 'sub-ada', email_at_link: 'ada@example.com' },
      ]);
      expect(await count(`SELECT 1 FROM user_settings WHERE user_id = $1`, [ownerId])).toBe(1);
      const memberships = await db.query(
        `SELECT o.is_personal, m.role FROM org_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1`,
        [ownerId],
      );
      expect(memberships.rows).toEqual([{ is_personal: true, role: 'owner' }]);
      const events = await db.query(
        `SELECT payload FROM domain_events WHERE type = 'user.provisioned' AND subject_id = $1`,
        [ownerId],
      );
      expect(events.rows).toEqual([{ payload: { method: 'oidc' } }]);

      const status = await from(app).get('/api/auth/local/status').expect(200);
      expect(status.body.awaiting_bootstrap).toBe(false);
    });

    it('gives anyone the provider vouches for an ordinary account of their own — and no org but their workspace', async () => {
      const before = await count(`SELECT 1 FROM org_members WHERE user_id = $1`, [ownerId]);
      const res = await signIn('sub-jit');
      expect(res.status).toBe(200);
      const jit = res.body.user.id as string;
      expect(res.body.user.email).toBe('jit@other.org');
      const memberships = await db.query(
        `SELECT o.is_personal, m.role FROM org_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1`,
        [jit],
      );
      expect(memberships.rows).toEqual([{ is_personal: true, role: 'owner' }]);
      expect(await count(`SELECT 1 FROM org_members WHERE user_id = $1`, [ownerId])).toBe(before);
    });

    it('signs a returning identity into the same account and creates nothing after the provider changes its email — which an account with no password then takes', async () => {
      idp.setAccounts({ ...ACCOUNTS, 'sub-ada': { email: 'ada.renamed@example.com', email_verified: true } });
      const before = await rowsCreated();
      try {
        const res = await signIn('sub-ada');
        expect(res.status).toBe(200);
        expect(res.body.user).toEqual({
          id: ownerId,
          email: 'ada.renamed@example.com',
          name: 'Ada Lovelace',
        });
      } finally {
        idp.setAccounts(ACCOUNTS);
      }
      expect(await rowsCreated()).toEqual(before);
      const seen = await db.query(`SELECT last_login_at FROM user_identities WHERE subject = 'sub-ada'`);
      expect(seen.rows[0].last_login_at).not.toBeNull();

      const back = await signIn('sub-ada');
      expect(back.body.user).toEqual({ id: ownerId, email: 'ada@example.com', name: 'Ada Lovelace' });
      expect(
        await count(`SELECT 1 FROM domain_events WHERE type = 'user.email_changed' AND subject_id = $1`, [
          ownerId,
        ]),
      ).toBe(2);
    });

    it('never links or adopts an account by its email: a match is refused and the account left as it was', async () => {
      const existing = await passwordAccount('dup@example.com');
      const before = await rowsCreated();
      const res = await signIn('sub-dup');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('oidc_account_exists');
      expect(await rowsCreated()).toEqual(before);
      const row = await db.query(
        `SELECT email, hashed_password IS NOT NULL AS has_password FROM users WHERE id = $1`,
        [existing],
      );
      expect(row.rows).toEqual([{ email: 'dup@example.com', has_password: true }]);
    });

    it('keeps an account’s address when its provider names one another account holds, or one it did not confirm', async () => {
      for (const changed of [
        { email: 'dup@example.com', email_verified: true },
        { email: 'ada.unconfirmed@example.com', email_verified: false },
      ]) {
        idp.setAccounts({ ...ACCOUNTS, 'sub-ada': changed });
        try {
          const res = await signIn('sub-ada');
          expect({ status: res.status, email: res.body.user?.email }).toEqual({
            status: 200,
            email: 'ada@example.com',
          });
        } finally {
          idp.setAccounts(ACCOUNTS);
        }
      }
      const held = await db.query(`SELECT email_verified FROM users WHERE lower(email) = 'dup@example.com'`);
      expect(held.rows).toEqual([{ email_verified: true }]);
    });

    it('refuses an identity with no email to make an account from, creating nothing', async () => {
      const before = await rowsCreated();
      const res = await signIn('sub-noemail');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('oidc_email_missing');
      expect(res.body.detail).toContain('email claim');
      expect(await rowsCreated()).toEqual(before);
    });
  });

  describe('invites', () => {
    it('lands a new invitee in the org, joined in the same transaction that made the account', async () => {
      const { orgId, token } = await invite('bob@example.com', 'admin');
      const res = await signIn('sub-bob', { invite: token });
      expect(res.status).toBe(200);
      expect(res.body.joined_org_id).toBe(orgId);
      const bob = res.body.user.id as string;
      const member = await db.query(`SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        bob,
      ]);
      expect(member.rows).toEqual([{ role: 'admin' }]);
      const used = await db.query(`SELECT accepted_by FROM org_invites WHERE token = $1`, [token]);
      expect(used.rows).toEqual([{ accepted_by: bob }]);
      expect(
        await count(`SELECT 1 FROM domain_events WHERE type = 'org.member_joined' AND org_id = $1`, [orgId]),
      ).toBe(1);
    });

    it('accepts an invite a returning identity signs in with', async () => {
      const { orgId, token } = await invite('ada@example.com');
      const res = await signIn('sub-ada', { invite: token });
      expect(res.status).toBe(200);
      expect(res.body.user.id).toBe(ownerId);
      expect(res.body.joined_org_id).toBe(orgId);
      expect(
        await count(`SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2`, [orgId, ownerId]),
      ).toBe(1);
    });

    it('still makes the account when the invite is spent, and joins nothing', async () => {
      const { orgId, token } = await invite('late@example.com');
      await db.query(`UPDATE org_invites SET expires_at = now() - interval '1 minute' WHERE token = $1`, [
        token,
      ]);
      const res = await signIn('sub-late', { invite: token });
      expect(res.status).toBe(200);
      expect(res.body.joined_org_id).toBeUndefined();
      expect(
        await count(`SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2`, [
          orgId,
          res.body.user.id,
        ]),
      ).toBe(0);
    });

    it('admits only the account at the address the invite was sent to — never one holding a forwarded link', async () => {
      const { orgId, token } = await invite('someone.else@example.com');
      const before = await rowsCreated();
      const stranger = await signIn('sub-stranger', { invite: token });
      expect({ status: stranger.status, code: stranger.body.code }).toEqual({
        status: 403,
        code: 'invite_email_mismatch',
      });
      expect(await rowsCreated()).toEqual(before);
      const returning = await signIn('sub-bob', { invite: token });
      expect({ status: returning.status, code: returning.body.code }).toEqual({
        status: 403,
        code: 'invite_email_mismatch',
      });
      expect(await count(`SELECT 1 FROM org_members WHERE org_id = $1`, [orgId])).toBe(1);
      const pending = await db.query(`SELECT accepted_by FROM org_invites WHERE token = $1`, [token]);
      expect(pending.rows).toEqual([{ accepted_by: null }]);
    });

    it('matches no invite to an address the provider did not confirm, until it confirms it', async () => {
      const quiet = await invite('quiet@other.org');
      const before = await rowsCreated();
      const unconfirmed = await signIn('sub-quiet', { invite: quiet.token });
      expect({ status: unconfirmed.status, code: unconfirmed.body.code }).toEqual({
        status: 403,
        code: 'invite_email_unverified',
      });
      expect(unconfirmed.body.detail).toContain('email_verified');
      expect(await rowsCreated()).toEqual(before);

      const { orgId, token } = await invite('jit@other.org');
      const returning = await signIn('sub-jit', { invite: token });
      expect({ status: returning.status, code: returning.body.code }).toEqual({
        status: 403,
        code: 'invite_email_unverified',
      });
      idp.setAccounts({ ...ACCOUNTS, 'sub-jit': { ...ACCOUNTS['sub-jit'], email_verified: true } });
      try {
        const confirmed = await signIn('sub-jit', { invite: token });
        expect(confirmed.status).toBe(200);
        expect(confirmed.body.joined_org_id).toBe(orgId);
      } finally {
        idp.setAccounts(ACCOUNTS);
      }
    });

    it('makes no account at all when joining the org fails', async () => {
      const { orgId, token } = await invite('fail@example.com');
      await db.query(`CREATE OR REPLACE FUNCTION e2e_refuse_join() RETURNS trigger LANGUAGE plpgsql AS $$
                      BEGIN RAISE EXCEPTION 'the join is refused by this test'; END $$`);
      await db.query(`CREATE TRIGGER e2e_refuse_join BEFORE INSERT ON org_members FOR EACH ROW
                      WHEN (NEW.org_id = '${orgId}'::uuid) EXECUTE FUNCTION e2e_refuse_join()`);
      try {
        const before = await rowsCreated();
        const res = await signIn('sub-fail', { invite: token });
        expect(res.status).toBe(500);
        expect(await rowsCreated()).toEqual(before);
        expect(await count(`SELECT 1 FROM users WHERE email = 'fail@example.com'`)).toBe(0);
      } finally {
        await db.query(`DROP TRIGGER e2e_refuse_join ON org_members`);
      }
    });
  });

  describe('an address its provider did not confirm, which holds and blocks nothing', () => {
    beforeAll(async () => {
      await reboot(ssoEnv({ LOCAL_AUTH_ENABLED: 'true' }));
    }, 30_000);

    afterAll(async () => {
      await reboot(ssoEnv());
    }, 30_000);

    async function holders(email: string): Promise<unknown[]> {
      const res = await db.query(
        `SELECT id, email_verified FROM users WHERE lower(email) = $1 ORDER BY email_verified`,
        [email],
      );
      return res.rows;
    }

    async function standing(email: string): Promise<unknown[]> {
      const res = await db.query(
        `SELECT id, email_verified, email_vouched FROM users WHERE lower(email) = $1 ORDER BY created_at`,
        [email],
      );
      return res.rows;
    }

    async function vouchedSignUp(email: string): Promise<{ id: string; token: string }> {
      const { token } = await invite(email);
      const res = await from(app)
        .post('/api/auth/local/register')
        .send({ email, password: PASSWORD, invite_token: token })
        .expect(201);
      return { id: res.body.user.id as string, token: res.body.token as string };
    }

    it('lets the person the provider confirms at an address take it after someone signed in with it unconfirmed, and their invite lands them', async () => {
      const mallory = await signIn('sub-mallory');
      expect(mallory.status).toBe(200);
      const { orgId, token } = await invite('ceo@corp.example', 'admin');
      const ceo = await signIn('sub-ceo', { invite: token });
      expect({ status: ceo.status, joined: ceo.body.joined_org_id }).toEqual({ status: 200, joined: orgId });
      const held = [
        { id: mallory.body.user.id, email_verified: false },
        { id: ceo.body.user.id, email_verified: true },
      ];
      expect(await holders('ceo@corp.example')).toEqual(held);

      idp.setAccounts({ ...ACCOUNTS, 'sub-mallory': { ...ACCOUNTS['sub-mallory'], email_verified: true } });
      try {
        const confirmedLater = await signIn('sub-mallory');
        expect({ status: confirmedLater.status, user: confirmedLater.body.user?.id }).toEqual({
          status: 200,
          user: mallory.body.user.id,
        });
      } finally {
        idp.setAccounts(ACCOUNTS);
      }
      expect(await holders('ceo@corp.example')).toEqual(held);
    });

    it('lets a password sign-up through an invite vouch for an address someone signed in with unconfirmed, and its password reach that account, while sarati-set-password sets none by the id of the account whose provider never confirmed the address', async () => {
      const mallory = await signIn('sub-mallory-too');
      expect(mallory.status).toBe(200);
      const { orgId, token } = await invite('cfo@corp.example');
      const registered = await from(app).post('/api/auth/local/register').send({
        email: 'CFO@corp.example',
        password: PASSWORD,
        name: '\u200bThe CFO\u202e',
        invite_token: token,
      });
      expect({
        status: registered.status,
        joined: registered.body.joined_org_id,
        name: registered.body.user?.name,
      }).toEqual({ status: 201, joined: orgId, name: 'The CFO' });
      const login = await from(app)
        .post('/api/auth/local/login')
        .send({ email: 'cfo@corp.example', password: PASSWORD });
      expect({ status: login.status, user: login.body.user?.id }).toEqual({
        status: 200,
        user: registered.body.user.id,
      });
      expect(await standing('cfo@corp.example')).toEqual([
        { id: mallory.body.user.id, email_verified: false, email_vouched: false },
        { id: registered.body.user.id, email_verified: false, email_vouched: true },
      ]);

      const byAddress = await runCli('set-password.cli.ts', ['CFO@corp.example'], {
        input: `${PASSWORD}-again\n${PASSWORD}-again\n`,
      });
      expect(byAddress.code).toBe(1);
      expect(byAddress.out.split('\n')).toEqual([
        '2 accounts use cfo@corp.example, so nothing was changed. Check who asked, then pass the id of the account you mean:',
        `  ${mallory.body.user.id as string}  not confirmed; signs in with ${idp.issuer}`,
        `  ${registered.body.user.id as string}  vouched for by an invite, never proven; signs in with password`,
        '',
      ]);
      expect(
        await runCli('set-password.cli.ts', [mallory.body.user.id as string], {
          input: `${PASSWORD}-again\n${PASSWORD}-again\n`,
        }),
      ).toEqual({
        code: 1,
        out: `cfo@corp.example is not an address this account holds confirmed, so password sign-in there doesn't reach it, and a password would be no way in. Nothing was changed. It signs in with ${idp.issuer}.\n`,
      });
      const reset = await runCli('set-password.cli.ts', [registered.body.user.id as string], {
        input: `${PASSWORD}-again\n${PASSWORD}-again\n`,
      });
      expect(reset).toEqual({
        code: 0,
        out: expect.stringContaining('Password updated for cfo@corp.example'),
      });
      const passwords = await db.query(
        `SELECT id, hashed_password IS NOT NULL AS has FROM users WHERE lower(email) = 'cfo@corp.example' ORDER BY 2`,
      );
      expect(passwords.rows).toEqual([
        { id: mallory.body.user.id, has: false },
        { id: registered.body.user.id, has: true },
      ]);
      await from(app)
        .post('/api/auth/local/login')
        .send({ email: 'cfo@corp.example', password: `${PASSWORD}-again` })
        .expect(200);
    }, 60_000);

    it('makes the single sign-on account of the person the provider confirms at an address a password sign-up vouched for, and its invite lands them; while it holds the address password sign-in there reaches no account, the new account can’t set a password (password_follows_provider), and the operator can neither set the vouched one’s password by its id nor connect single sign-on to it', async () => {
      const { id: squatter } = await vouchedSignUp('coo@corp.example');
      const { orgId, token } = await invite('coo@corp.example');
      const coo = await signIn('sub-coo', { invite: token });
      expect({ status: coo.status, joined: coo.body.joined_org_id }).toEqual({ status: 200, joined: orgId });
      expect(await standing('coo@corp.example')).toEqual([
        { id: squatter, email_verified: false, email_vouched: true },
        { id: coo.body.user.id, email_verified: true, email_vouched: false },
      ]);
      const login = await from(app)
        .post('/api/auth/local/login')
        .send({ email: 'coo@corp.example', password: PASSWORD });
      expect({ status: login.status, code: login.body.code }).toEqual({
        status: 401,
        code: 'invalid_credentials',
      });
      const first = await from(app)
        .post('/api/account/password')
        .set('Authorization', `Bearer ${coo.body.token as string}`)
        .send({ new_password: 'the-coo-wants-a-password-too' });
      expect({ status: first.status, code: first.body.code }).toEqual({
        status: 409,
        code: 'password_follows_provider',
      });
      const hashOf = async (): Promise<unknown[]> =>
        (await db.query(`SELECT hashed_password FROM users WHERE id = $1`, [squatter])).rows;
      const hashed = await hashOf();
      expect(
        await runCli('set-password.cli.ts', [squatter], { input: `${PASSWORD}-again\n${PASSWORD}-again\n` }),
      ).toEqual({
        code: 1,
        out: `Another account holds coo@corp.example confirmed, so password sign-in there doesn't reach this one, which an invite only vouched for, and a password would be no way in. Nothing was changed. It signs in with nothing. To remove it instead: sarati-delete-account ${squatter}\n`,
      });
      expect(await runCli('link-sso.cli.ts', [squatter, 'sub-coo-squatter'])).toEqual({
        code: 1,
        out: `coo@corp.example is only vouched for by an invite, never proven, and another account has confirmed it since, so nothing was connected. Whoever made it can connect single sign-on in Settings → Security while signed in; to remove it instead: sarati-delete-account ${squatter}.\n`,
      });
      expect(await hashOf()).toEqual(hashed);
      expect(await count(`SELECT 1 FROM user_identities WHERE user_id = $1`, [squatter])).toBe(0);
    }, 60_000);

    it('sarati-link-sso refuses an address only an invite vouched for, by address naming the account as never proven and how it signs in, and by its id too; whoever made it connects single sign-on in Settings, and the next single sign-on, the provider confirming the address, confirms it and ends the vouch; --list marks it', async () => {
      const { id: cto, token } = await vouchedSignUp('cto@corp.example');
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link)
         VALUES (gen_random_uuid(), $1, 'https://github.com', '4242', 'cto@corp.example')`,
        [cto],
      );
      const link = (args: string[]) => runCli('link-sso.cli.ts', args);
      expect((await link(['--list'])).out).toContain(
        `${cto}\tcto@corp.example\t4242 at https://github.com\tvouched for by an invite, never proven\n`,
      );
      const byAddress = await link(['cto@corp.example', 'sub-cto']);
      expect(byAddress).toEqual({
        code: 1,
        out: [
          "The only account using cto@corp.example doesn't hold it confirmed, so nothing was changed. Check who asked, then pass the account's id:",
          `  ${cto}  vouched for by an invite, never proven; signs in with password, https://github.com`,
          '',
        ].join('\n'),
      });
      expect(await link([cto, 'sub-cto'])).toEqual({
        code: 1,
        out: `cto@corp.example is only vouched for by an invite, never proven, so nothing was connected: the password whoever made it set would still sign in beside the subject. Whoever made it connects single sign-on in Settings → Security; if they can't sign in, hand it to them first with sarati-set-password ${cto}.\n`,
      });
      expect(await count(`SELECT 1 FROM user_identities WHERE subject = 'sub-cto'`)).toBe(0);

      const flow = { ...newBinding(), address: clientAddress() };
      const started = await from(app, flow.address)
        .post('/api/auth/oidc/link/start')
        .set('Authorization', `Bearer ${token}`)
        .send({ binding_hash: flow.bindingHash })
        .expect(200);
      const linking = {
        binding: flow.binding,
        state: started.body.state as string,
        authorizeUrl: started.body.authorize_url as string,
        address: flow.address,
      };
      const linked = await complete(
        linking,
        await authorize(linking, 'sub-cto'),
        '/api/auth/oidc/link/complete',
        token,
      );
      expect({ status: linked.status, body: linked.body }).toEqual({
        status: 200,
        body: { connected: true, email: 'cto@corp.example' },
      });
      const signedIn = await signIn('sub-cto');
      expect({ status: signedIn.status, user: signedIn.body.user?.id }).toEqual({ status: 200, user: cto });
      expect(await standing('cto@corp.example')).toEqual([
        { id: cto, email_verified: true, email_vouched: false },
      ]);
      expect((await link(['--list'])).out).not.toContain('cto@corp.example');
    }, 60_000);

    it('answers an unconfirmed address alike whether an account holds it or not, so signing in reveals no one’s account', async () => {
      const probes = [await signIn('sub-prober'), await signIn('sub-prober-too')];
      expect(probes.map((p) => [p.status, Object.keys(p.body).sort()])).toEqual([
        [200, ['expires_at', 'session_expires_at', 'token', 'user']],
        [200, ['expires_at', 'session_expires_at', 'token', 'user']],
      ]);
      expect(await holders('ada@example.com')).toEqual([
        { id: probes[0]!.body.user.id, email_verified: false },
        { id: ownerId, email_verified: true },
      ]);
      expect(await runCli('set-password.cli.ts', ['nobody.yet@corp.example'])).toEqual({
        code: 1,
        out: expect.stringContaining('  not confirmed; signs in with '),
      });
    }, 60_000);

    /** Every record a workspace keeps of `email`: the events naming it, in a workspace or none, and the invites sent to it. */
    async function recordsOf(email: string): Promise<{ events: unknown[]; invites: unknown[] }> {
      const events = await db.query(
        `SELECT id, org_id, type, payload::text AS payload FROM domain_events
          WHERE lower(payload ->> 'email') = $1 ORDER BY id`,
        [email],
      );
      const invites = await db.query(
        `SELECT id, org_id, expires_at <= now() AS expired FROM org_invites WHERE lower(email) = $1 ORDER BY id`,
        [email],
      );
      return { events: events.rows, invites: invites.rows };
    }

    /** The owner's records of `email` in three workspaces: an invite it revoked, one that expired, and one in a workspace it deleted since. */
    async function recordsMadeOf(
      email: string,
    ): Promise<{ revokedIn: string; expired: string; deletedWith: string }> {
      const revoked = await invite(email);
      await from(app)
        .delete(`/api/orgs/${revoked.orgId}/invites/${revoked.id}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      const expired = await invite(email);
      await db.query(
        `UPDATE org_invites SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1`,
        [expired.id],
      );
      const deleted = await invite(email);
      await from(app)
        .delete(`/api/orgs/${deleted.orgId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      return { revokedIn: revoked.orgId, expired: expired.id, deletedWith: deleted.id };
    }

    async function deleteAccount(token: string, userId: string, email: string): Promise<void> {
      await from(app)
        .post('/api/account/deletion')
        .set('Authorization', `Bearer ${token}`)
        .send({ confirm_email: email })
        .expect(202);
      expect(await app.get(AccountDeletionService).finish(userId)).toBe(true);
    }

    const tombstone = async (id: string): Promise<unknown> =>
      (await db.query(`SELECT email, email_held_at_mark FROM users WHERE id = $1`, [id])).rows[0];

    it('deletes an account made from an address its provider did not confirm without touching any workspace’s records of it, and the person it confirms there takes it out of all of them', async () => {
      const address = 'ceo@corp.example';
      const made = await recordsMadeOf(address);
      const before = await recordsOf(address);
      expect(before.invites).toContainEqual({ id: made.expired, org_id: expect.any(String), expired: true });

      const mallory = await signIn('sub-mallory');
      expect(mallory.status).toBe(200);
      const malloryId = mallory.body.user.id as string;
      await deleteAccount(mallory.body.token as string, malloryId, address);
      expect(await recordsOf(address)).toEqual(before);
      expect(await tombstone(malloryId)).toEqual({
        email: `deleted-${malloryId}@deleted.invalid`,
        email_held_at_mark: false,
      });

      const ceo = await signIn('sub-ceo');
      expect(ceo.status).toBe(200);
      await deleteAccount(ceo.body.token as string, ceo.body.user.id as string, address);
      expect(await tombstone(ceo.body.user.id as string)).toMatchObject({ email_held_at_mark: true });
      const revoked = await db.query(
        `SELECT type, payload ->> 'email' AS email FROM domain_events
          WHERE org_id = $1 AND type IN ('org.member_invited', 'org.invite_revoked') ORDER BY type`,
        [made.revokedIn],
      );
      expect(revoked.rows).toEqual([
        { type: 'org.invite_revoked', email: null },
        { type: 'org.member_invited', email: null },
      ]);
      expect((await db.query(`SELECT id FROM org_invites WHERE id = $1`, [made.expired])).rows).toEqual([]);
      const orgless = await db.query(
        `SELECT id FROM domain_events WHERE type = 'org.member_invited' AND subject_id = $1`,
        [made.deletedWith],
      );
      expect(orgless.rows).toEqual([]);
      expect(await recordsOf(address)).toEqual({ events: [], invites: [] });
    }, 60_000);

    it('keeps no address its provider did not confirm as one the account moved away from, so deleting it once its provider confirms another touches no workspace’s records of the first', async () => {
      const address = 'ceo@corp.example';
      await recordsMadeOf(address);
      const before = await recordsOf(address);
      const mallory = await signIn('sub-mallory');
      expect(mallory.status).toBe(200);
      const malloryId = mallory.body.user.id as string;
      const moved = `mallory-${randomBytes(4).toString('hex')}@corp.example`;
      idp.setAccounts({ ...ACCOUNTS, 'sub-mallory': { email: moved, email_verified: true } });
      let token = '';
      try {
        const again = await signIn('sub-mallory');
        expect(again.body.user).toMatchObject({ id: malloryId, email: moved });
        token = again.body.token as string;
      } finally {
        idp.setAccounts(ACCOUNTS);
      }
      const row = await db.query(`SELECT email_verified, former_emails FROM users WHERE id = $1`, [
        malloryId,
      ]);
      expect(row.rows).toEqual([{ email_verified: true, former_emails: null }]);

      await deleteAccount(token, malloryId, moved);
      expect(await recordsOf(address)).toEqual(before);
    }, 60_000);
  });

  describe('connecting single sign-on to a password account', () => {
    let carol = '';
    let carolSession = '';

    beforeAll(async () => {
      await reboot(ssoEnv({ LOCAL_AUTH_ENABLED: 'true' }));
      carol = await passwordAccount('carol@example.com');
      const login = await from(app)
        .post('/api/auth/local/login')
        .send({ email: 'carol@example.com', password: PASSWORD })
        .expect(200);
      carolSession = login.body.token as string;
    }, 30_000);

    async function linkStart(token: string) {
      const flow = { ...newBinding(), address: clientAddress() };
      const res = await from(app, flow.address)
        .post('/api/auth/oidc/link/start')
        .set('Authorization', `Bearer ${token}`)
        .send({ binding_hash: flow.bindingHash });
      return {
        res,
        flow: { ...flow, state: res.body.state as string, authorizeUrl: res.body.authorize_url as string },
      };
    }

    it('asks a session that last proved who it is over 10 minutes ago to confirm it is them first', async () => {
      const stale = await sessionFor(db, carol, SSO_SECRET_KEY, { verifiedAgoMs: 11 * 60_000 });
      const refused = await linkStart(stale);
      expect([refused.res.status, refused.res.body.code]).toEqual([403, 'reauth_required']);
    });

    it('is a signed-in person’s act, never an API key’s', async () => {
      const key = await from(app)
        .post('/api/api-keys')
        .set('Authorization', `Bearer ${carolSession}`)
        .send({ name: 'ci', scopes: ['workflow:read'] })
        .expect(201);
      const res = await linkStart(key.body.key as string);
      expect(res.res.status).toBe(403);
      expect(res.res.body.detail).toContain('Use a signed-in session');
    });

    it('connects the identity, and the next single sign-on lands in the same account', async () => {
      const { res, flow } = await linkStart(carolSession);
      expect(res.status).toBe(200);
      const answer = await authorize({ ...flow, binding: flow.binding }, 'sub-carol');
      const linked = await complete(
        { ...flow, binding: flow.binding },
        answer,
        '/api/auth/oidc/link/complete',
        carolSession,
      );
      expect(linked.status).toBe(200);
      expect(linked.body).toEqual({ connected: true, email: 'carol.sso@example.com' });
      expect(
        await count(`SELECT 1 FROM domain_events WHERE type = 'user.identity_linked' AND subject_id = $1`, [
          carol,
        ]),
      ).toBe(1);

      const sso = await signIn('sub-carol');
      expect(sso.status).toBe(200);
      expect(sso.body.user).toMatchObject({ id: carol, email: 'carol@example.com' });
      const me = await from(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${carolSession}`)
        .expect(200);
      expect(me.body.sign_in).toEqual({
        password: true,
        providers: { oidc: { connected: true, email: 'carol.sso@example.com' } },
        two_step: { on: false, backup_codes_left: 0 },
      });
    });

    it('makes the person sign in at the provider again, so a provider session someone left open in the browser is never the one connected', async () => {
      const kim = await passwordAccount('kim@example.com');
      const kimSession = await sessionFor(db, kim, SSO_SECRET_KEY);
      const browser = new OidcBrowser();
      const leftOpen = await browser.authorize(
        (await directAuthorization()).url,
        REDIRECT_URI,
        'sub-left-open',
      );
      expect(leftOpen.code).toEqual(expect.any(String));

      const { res, flow } = await linkStart(kimSession);
      expect(res.status).toBe(200);
      const answer = await authorize({ ...flow, binding: flow.binding }, 'sub-kim', browser);
      const linked = await complete(
        { ...flow, binding: flow.binding },
        answer,
        '/api/auth/oidc/link/complete',
        kimSession,
      );
      expect(linked.body).toEqual({ connected: true, email: 'kim.sso@example.com' });
      const identities = await db.query(`SELECT subject FROM user_identities WHERE user_id = $1`, [kim]);
      expect(identities.rows).toEqual([{ subject: 'sub-kim' }]);
      expect(await count(`SELECT 1 FROM user_identities WHERE subject = 'sub-left-open'`)).toBe(0);
    });

    it('refuses a second identity for the same account, and an identity another account holds', async () => {
      const again = await linkStart(carolSession);
      expect(again.res.status).toBe(409);
      expect(again.res.body.code).toBe('oidc_already_linked');

      const other = await passwordAccount('other@example.com');
      const otherSession = await sessionFor(db, other, SSO_SECRET_KEY);
      const { flow } = await linkStart(otherSession);
      const answer = await authorize({ ...flow, binding: flow.binding }, 'sub-carol');
      const taken = await complete(
        { ...flow, binding: flow.binding },
        answer,
        '/api/auth/oidc/link/complete',
        otherSession,
      );
      expect(taken.status).toBe(409);
      expect(taken.body.code).toBe('oidc_identity_in_use');
      expect(await count(`SELECT 1 FROM user_identities WHERE user_id = $1`, [other])).toBe(0);
    });

    it('disconnects while the account keeps its password, and never leaves an account with no way in', async () => {
      const disconnected = await from(app)
        .delete('/api/auth/oidc/link')
        .set('Authorization', `Bearer ${carolSession}`)
        .expect(200);
      carolSession = disconnected.body.token as string;
      const twice = await from(app)
        .delete('/api/auth/oidc/link')
        .set('Authorization', `Bearer ${carolSession}`)
        .expect(404);
      expect(twice.body.code).toBe('oidc_not_linked');
      const me = await from(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${carolSession}`)
        .expect(200);
      expect(me.body.sign_in.providers.oidc).toEqual({ connected: false, email: null });

      const ssoOnly = await from(app)
        .delete('/api/auth/oidc/link')
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(409);
      expect(ssoOnly.body.code).toBe('oidc_last_sign_in_method');
      expect(await count(`SELECT 1 FROM user_identities WHERE user_id = $1`, [ownerId])).toBe(1);
    });

    it('keeps single sign-on connected while password sign-in is off, though the account has a password', async () => {
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES ($1, $2, $3, 'sub-carol', NULL)`,
        [randomUUID(), carol, idp.issuer],
      );
      await reboot(ssoEnv());
      try {
        const ssoSession = await sessionFor(db, carol, SSO_SECRET_KEY, {
          via: { method: 'oidc', idp: idp.issuer },
        });
        const refusedUnlink = await from(app)
          .delete('/api/auth/oidc/link')
          .set('Authorization', `Bearer ${ssoSession}`)
          .expect(409);
        expect(refusedUnlink.body.code).toBe('oidc_last_sign_in_method');
        expect(await count(`SELECT 1 FROM user_identities WHERE user_id = $1`, [carol])).toBe(1);
      } finally {
        await reboot(ssoEnv({ LOCAL_AUTH_ENABLED: 'true' }));
      }
    }, 60_000);
  });

  describe('which sessions each configuration accepts', () => {
    let passwordSession = '';
    let ssoSession = '';
    let claimless = '';
    const me = (token: string) => from(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);

    beforeAll(async () => {
      passwordSession = await sessionFor(db, ownerId, SSO_SECRET_KEY);
      ssoSession = await sessionFor(db, ownerId, SSO_SECRET_KEY, {
        via: { method: 'oidc', idp: idp.issuer },
      });
      claimless = await new SignJWT({})
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(LOCAL_ISSUER)
        .setSubject(ownerId)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(new TextEncoder().encode(SSO_SECRET_KEY));
    });

    it('takes both while LOCAL_AUTH_ENABLED=true keeps passwords beside single sign-on, and never a token that names no session', async () => {
      await reboot(ssoEnv({ LOCAL_AUTH_ENABLED: 'true' }));
      await me(passwordSession).expect(200);
      await me(ssoSession).expect(200);
      expect((await me(claimless).expect(401)).body.code).toBe('token_rejected');
    }, 30_000);

    it('signs password sessions out once single sign-on turns passwords off, and keeps single sign-on ones', async () => {
      await reboot(ssoEnv());
      expect((await me(passwordSession).expect(401)).body.code).toBe('token_rejected');
      await me(claimless).expect(401);
      await me(ssoSession).expect(200);
      const login = await from(app)
        .post('/api/auth/local/login')
        .send({ email: 'carol@example.com', password: PASSWORD })
        .expect(404);
      expect(login.body.code).toBe('local_auth_disabled');
    }, 30_000);

    it('refuses single sign-on sessions once OIDC_ISSUER names another issuer — a trailing slash apart is another', async () => {
      await reboot(ssoEnv({ OIDC_ISSUER: `${idp.issuer}/` }));
      await me(ssoSession).expect(401);
    }, 30_000);

    it('refuses them once single sign-on is off, and still refuses a token from before sessions were rows', async () => {
      await reboot({});
      await me(ssoSession).expect(401);
      await me(passwordSession).expect(200);
      expect((await me(claimless).expect(401)).body.code).toBe('token_rejected');
    }, 30_000);

    it('with an issuer alone and passwords off: no sign-in door is open and even a well-signed session is refused', async () => {
      await reboot({ OIDC_ISSUER: idp.issuer, LOCAL_AUTH_ENABLED: 'false' });
      const started = await from(app)
        .post('/api/auth/oidc/start')
        .send({ binding_hash: newBinding().bindingHash })
        .expect(404);
      expect(started.body.code).toBe('oidc_disabled');
      const completed = await from(app)
        .post('/api/auth/oidc/complete')
        .send({ code: 'c', state: 's', binding: newBinding().binding })
        .expect(404);
      expect(completed.body.code).toBe('oidc_disabled');
      await me(claimless).expect(401);
      await me(ssoSession).expect(401);
    }, 30_000);

    afterAll(async () => {
      await reboot(ssoEnv());
    }, 30_000);
  });

  describe('what only a real provider refuses', () => {
    it('spends a state once: of two completions racing for it, exactly one signs in', async () => {
      const flow = await start();
      const answer = await authorize(flow, 'sub-race');
      const side = new Client({ connectionString: databaseUrl });
      await side.connect();
      try {
        await side.query('BEGIN');
        await side.query('LOCK TABLE oidc_login_states IN ACCESS EXCLUSIVE MODE');
        const racing = [complete(flow, answer).then((r) => r), complete(flow, answer).then((r) => r)];
        for (let i = 0; i < 200; i++) {
          const waiting = await side.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
              WHERE c.relname = 'oidc_login_states' AND NOT l.granted
                AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          );
          if (waiting.rows[0]!.n === 2) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        const parked = await side.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
            WHERE c.relname = 'oidc_login_states' AND NOT l.granted
              AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
        expect(parked.rows[0]!.n).toBe(2);
        await side.query('COMMIT');
        const results = await Promise.all(racing);
        expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
        expect(results.find((r) => r.status === 400)!.body.code).toBe('oidc_state_invalid');
      } finally {
        await side.end();
      }
      expect(await count(`SELECT 1 FROM user_identities WHERE subject = 'sub-race'`)).toBe(1);
    });

    it('binds a code to the flow that asked for it (PKCE), and a spent code never redeems twice', async () => {
      const a = await start();
      const b = await start();
      const answerA = await authorize(a, 'sub-pkce');
      const crossed = await complete(b, answerA);
      expect(crossed.status).toBe(401);
      expect(crossed.body.code).toBe('oidc_token_rejected');

      const own = await complete(a, answerA);
      expect(own.status).toBe(200);
      const c = await start();
      const replayed = await complete(c, answerA);
      expect(replayed.status).toBe(401);
      expect(replayed.body.code).toBe('oidc_token_rejected');
    });

    it('takes no identity-provider token as an API bearer: the retired door answers 401 and creates nothing', async () => {
      const { url, verifier, discovery } = await directAuthorization();
      const callback = await new OidcBrowser().authorize(url, REDIRECT_URI, 'sub-member');
      const basic = Buffer.from(
        `${encodeURIComponent(idp.clientId)}:${encodeURIComponent(idp.clientSecret)}`,
      ).toString('base64');
      const tokens = (await (
        await fetch(discovery.token_endpoint!, {
          method: 'POST',
          headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: callback.code!,
            redirect_uri: REDIRECT_URI,
            code_verifier: verifier,
          }),
        })
      ).json()) as { id_token?: string };
      expect(decodeJwt(tokens.id_token!)).toMatchObject({ iss: idp.issuer, sub: 'sub-member' });

      // Everything the retired door once read, pointed at this provider's real keys.
      await reboot(ssoEnv({ OIDC_JWKS_URL: discovery.jwks_uri!, OIDC_AUDIENCE: idp.clientId }));
      const before = await rowsCreated();
      const res = await from(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${tokens.id_token!}`)
        .expect(401);
      expect(res.body.code).toBe('token_rejected');
      expect(await rowsCreated()).toEqual(before);
    });

    it('limits sign-in starts to 20 a minute from one address', async () => {
      const address = clientAddress();
      const statuses: number[] = [];
      for (let i = 0; i < 21; i++) {
        const res = await from(app, address)
          .post('/api/auth/oidc/start')
          .send({ binding_hash: newBinding().bindingHash });
        statuses.push(res.status);
      }
      expect(statuses).toEqual([...Array<number>(20).fill(200), 429]);
    });
  });

  describe('OIDC_ALLOWED_DOMAINS', () => {
    beforeAll(async () => {
      await reboot(ssoEnv({ OIDC_ALLOWED_DOMAINS: 'example.com' }));
    }, 30_000);

    afterAll(async () => {
      await reboot(ssoEnv());
    }, 30_000);

    it('admits a verified address at a listed domain', async () => {
      const res = await signIn('sub-member');
      expect(res.status).toBe(200);
      expect(res.body.user.email).toBe('member@example.com');
    });

    it('refuses an address the provider did not verify, naming the claim, and one at another domain', async () => {
      const before = await rowsCreated();
      const unverified = await signIn('sub-unverified');
      expect(unverified.status).toBe(403);
      expect(unverified.body.code).toBe('oidc_email_unverified');
      expect(unverified.body.detail).toContain('email_verified');
      const outsider = await signIn('sub-outsider');
      expect(outsider.status).toBe(403);
      expect(outsider.body.code).toBe('oidc_domain_not_allowed');
      expect(await rowsCreated()).toEqual(before);
    });

    it('holds a returning identity to the rule too', async () => {
      const res = await signIn('sub-jit');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('oidc_email_unverified');
    });
  });

  describe('pnpm auth:link-sso — connecting accounts made before single sign-on', () => {
    const run = (args: string[], issuer = idp.issuer) => runCli('link-sso.cli.ts', args, { issuer });
    const CLERK_ID = 'user_2NNEqL2nrIRdJ194ndJqAHwEfxC';

    async function account(
      email: string,
      clerkUserId: string | null,
      verified = true,
      id = randomUUID(),
    ): Promise<string> {
      await db.query(
        `INSERT INTO users (id, email, name, clerk_user_id, email_verified, created_at, updated_at)
         VALUES ($1, $2, 'Before', $3, $4, now(), now())`,
        [id, email, clerkUserId, verified],
      );
      return id;
    }

    async function subjectsOf(userId: string): Promise<unknown[]> {
      const res = await db.query(`SELECT subject FROM user_identities WHERE user_id = $1 AND issuer = $2`, [
        userId,
        idp.issuer,
      ]);
      return res.rows;
    }

    const identityEvents = async (userId: string): Promise<string[]> =>
      (
        await db.query<{ type: string; payload: { issuer: string; via?: string } }>(
          `SELECT type, payload FROM domain_events WHERE subject_id = $1 AND type LIKE 'user.identity_%' ORDER BY created_at`,
          [userId],
        )
      ).rows.map(({ type, payload }) => {
        expect(payload.issuer).toBe(idp.issuer);
        return payload.via === 'operator' ? `${type} by the operator` : type;
      });

    it('links the account to its subject, and its next single sign-on lands there', async () => {
      const legacy = await account('legacy@example.com', 'sub-legacy');
      const linked = await run(['Legacy@Example.com', 'sub-legacy']);
      expect(linked).toEqual({
        code: 0,
        out: expect.stringContaining('Linked legacy@example.com to sub-legacy'),
      });
      const again = await run(['legacy@example.com', 'sub-legacy']);
      expect(again).toEqual({ code: 0, out: expect.stringContaining('already signs in as sub-legacy') });
      expect(await identityEvents(legacy)).toEqual(['user.identity_linked by the operator']);

      const res = await signIn('sub-legacy');
      expect(res.status).toBe(200);
      expect(res.body.user.id).toBe(legacy);
    }, 60_000);

    it('refuses an unknown email, a subject another account holds, and a run without OIDC_ISSUER', async () => {
      expect(await run(['nobody@example.com', 'sub-x'])).toEqual({
        code: 1,
        out: expect.stringContaining('No account'),
      });
      expect(await run(['dup@example.com', 'sub-ada'])).toEqual({
        code: 1,
        out: expect.stringMatching(/already signs in to another account .*--move/s),
      });
      expect(await run(['legacy@example.com', 'sub-legacy-elsewhere'])).toEqual({
        code: 1,
        out: expect.stringContaining('already connected to a different subject'),
      });
      expect(await run(['dup@example.com', 'sub-x'], '')).toEqual({
        code: 1,
        out: expect.stringContaining('OIDC_ISSUER is not set'),
      });
      expect(await count(`SELECT 1 FROM user_identities WHERE subject = 'sub-x'`)).toBe(0);
    }, 60_000);

    it('lists the accounts not yet connected that hold a subject from before, and connects one to the subject the retired token sign-in stored', async () => {
      const token = await account('sub-oldtoken@oidc.local', 'sub-oldtoken');
      const clerk = await account('clerk.person@example.com', CLERK_ID);
      const listed = await run(['--list']);
      expect(listed.code).toBe(0);
      expect(listed.out).toContain(
        `${token}\tsub-oldtoken@oidc.local\tsub-oldtoken (the retired token sign-in)`,
      );
      expect(listed.out).toContain(`${clerk}\tclerk.person@example.com\t${CLERK_ID} (Clerk)`);
      expect(listed.out).not.toContain('legacy@example.com');

      expect(await run(['sub-oldtoken@oidc.local'])).toEqual({
        code: 0,
        out: expect.stringContaining('Linked sub-oldtoken@oidc.local to sub-oldtoken'),
      });
      expect(await subjectsOf(token)).toEqual([{ subject: 'sub-oldtoken' }]);
      expect(await run([clerk])).toEqual({ code: 1, out: expect.stringContaining('issued by Clerk') });
      expect(await subjectsOf(clerk)).toEqual([]);
    }, 60_000);

    it('connects every account the retired token sign-in made with --all, leaving Clerk’s for a subject of its own', async () => {
      const a = await account('sub-all-a@oidc.local', 'sub-all-a');
      const b = await account('all.b@example.com', 'sub-all-b');
      const all = await run(['--all']);
      expect(all.code).toBe(0);
      expect(all.out).toContain('Linked sub-all-a@oidc.local to sub-all-a');
      expect(all.out).toContain('Linked all.b@example.com to sub-all-b');
      expect(all.out).toContain('Skipped clerk.person@example.com');
      expect([await subjectsOf(a), await subjectsOf(b)]).toEqual([
        [{ subject: 'sub-all-a' }],
        [{ subject: 'sub-all-b' }],
      ]);
      expect(await count(`SELECT 1 FROM user_identities WHERE subject = $1`, [CLERK_ID])).toBe(0);
      expect((await run(['--list'])).out).not.toContain('sub-all-a');
    }, 60_000);

    it('moves an identity a first sign-in gave a new account with --move: the new one is signed out wherever it signed in through it, the old account then signs in and takes its address, which the new one gives up', async () => {
      const old = await account('sub-early@oidc.local', 'sub-early');
      const early = await signIn('sub-early');
      expect(early.status).toBe(200);
      const made = early.body.user.id as string;
      expect(made).not.toBe(old);
      await sessionFor(db, made, SSO_SECRET_KEY);

      expect(await run(['sub-early@oidc.local'])).toEqual({
        code: 1,
        out: expect.stringContaining('--move'),
      });
      const moved = await run(['sub-early@oidc.local', '--move']);
      expect(moved.code).toBe(0);
      expect(moved.out).toContain(`Moved sub-early at ${idp.issuer} from early@example.com`);
      expect(moved.out).toContain('1 session(s) it signed in through single sign-on ended.');
      expect([await subjectsOf(old), await subjectsOf(made)]).toEqual([[{ subject: 'sub-early' }], []]);
      expect(await identityEvents(old)).toEqual(['user.identity_linked by the operator']);
      expect((await identityEvents(made)).at(-1)).toBe('user.identity_unlinked by the operator');
      const meWith = (token: string) => from(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
      expect((await meWith(early.body.token as string)).status).toBe(401);
      const sessions = await db.query(
        `SELECT method, idp, revoked_reason FROM auth_sessions WHERE user_id = $1 ORDER BY method`,
        [made],
      );
      expect(sessions.rows).toEqual([
        { method: 'oidc', idp: idp.issuer, revoked_reason: 'provider_disconnected' },
        { method: 'password', idp: null, revoked_reason: null },
      ]);

      const back = await signIn('sub-early');
      expect(back.body.user).toMatchObject({ id: old, email: 'early@example.com' });
      const held = await db.query(
        `SELECT id, email_verified FROM users WHERE lower(email) = 'early@example.com' ORDER BY email_verified`,
      );
      expect(held.rows).toEqual([
        { id: made, email_verified: false },
        { id: old, email_verified: true },
      ]);
    }, 60_000);

    /** An invite the owner sends `email` from a new workspace, revoked unless `keep`, expired too with `expire`: the workspace and the invite's token. */
    async function sentTo(
      email: string,
      { keep = false, expire = false }: { keep?: boolean; expire?: boolean } = {},
    ): Promise<{ org: string; token: string }> {
      const owner = await sessionFor(db, ownerId, SSO_SECRET_KEY, {
        via: { method: 'oidc', idp: idp.issuer },
      });
      const as = (path: string) => from(app).post(path).set('Authorization', `Bearer ${owner}`);
      const org = (
        await as('/api/orgs')
          .send({ name: `Team ${randomBytes(3).toString('hex')}` })
          .expect(201)
      ).body.id as string;
      const made = await as(`/api/orgs/${org}/invites`).send({ email, role: 'member' }).expect(201);
      if (expire)
        await db.query(`UPDATE org_invites SET expires_at = now() - interval '1 second' WHERE id = $1`, [
          made.body.id,
        ]);
      if (!keep && !expire) {
        await from(app)
          .delete(`/api/orgs/${org}/invites/${made.body.id as string}`)
          .set('Authorization', `Bearer ${owner}`)
          .expect(200);
      }
      return { org, token: made.body.token as string };
    }

    /** For each workspace, whether one of its events names `email` or an invite there is sent to it. */
    async function naming(email: string, orgs: string[]): Promise<boolean[]> {
      const { rows } = await db.query<{ org: string }>(
        `SELECT org_id::text AS org FROM domain_events WHERE org_id = ANY($1::uuid[]) AND lower(payload ->> 'email') = $2
         UNION SELECT org_id::text FROM org_invites WHERE org_id = ANY($1::uuid[]) AND lower(email) = $2`,
        [orgs, email],
      );
      return orgs.map((org) => rows.some((row) => row.org === org));
    }

    async function deleteAndFinish(userId: string): Promise<void> {
      await app.get(AccountDeletionService).mark(userId);
      expect(await app.get(AccountDeletionService).finish(userId)).toBe(true);
    }

    it('takes an address --move took from an account out only of the records made before the move, with the invite it accepted there and that invite’s events; the account that signs in and takes it keeps every record made since', async () => {
      const subject = `sub-moved-${randomBytes(4).toString('hex')}`;
      const address = `${subject}@example.com`;
      const legacy = await account(`${subject}@oidc.local`, subject);
      idp.setAccounts({ ...ACCOUNTS, [subject]: { email: address, email_verified: true } });
      try {
        const first = await signIn(subject);
        const mistaken = first.body.user.id as string;
        const joined = await sentTo(address, { keep: true });
        await from(app)
          .post(`/api/orgs/invites/${joined.token}/accept`)
          .set('Authorization', `Bearer ${first.body.token as string}`)
          .expect(200);
        const before = await sentTo(address, { expire: true });
        expect((await run([`${subject}@oidc.local`, '--move'])).code).toBe(0);
        expect((await signIn(subject)).body.user).toMatchObject({ id: legacy, email: address });
        const since = await sentTo(address);

        await deleteAndFinish(mistaken);
        expect(await naming(address, [joined.org, before.org, since.org])).toEqual([false, false, true]);
      } finally {
        idp.setAccounts(ACCOUNTS);
      }
    }, 60_000);

    it('takes an address single sign-on moved an account from and back to, which --move then took, out of the records of both its stints and the time between, and of none made once another account confirmed it', async () => {
      const subject = `sub-stints-${randomBytes(4).toString('hex')}`;
      const address = `${subject}@example.com`;
      const legacy = await account(`${subject}@oidc.local`, subject);
      const claiming = (email: string) =>
        idp.setAccounts({ ...ACCOUNTS, [subject]: { email, email_verified: true } });
      try {
        claiming(address);
        const moved = (await signIn(subject)).body.user.id as string;
        const first = await sentTo(address);
        claiming(`${subject}.between@example.com`);
        expect((await signIn(subject)).body.user.id).toBe(moved);
        const between = await sentTo(address);
        claiming(address);
        expect((await signIn(subject)).body.user).toMatchObject({ id: moved, email: address });
        const second = await sentTo(address);
        expect((await run([`${subject}@oidc.local`, '--move'])).code).toBe(0);
        expect((await signIn(subject)).body.user).toMatchObject({ id: legacy, email: address });
        const since = await sentTo(address);

        await deleteAndFinish(moved);
        expect(await naming(address, [first.org, between.org, second.org, since.org])).toEqual([
          false,
          false,
          false,
          true,
        ]);
      } finally {
        idp.setAccounts(ACCOUNTS);
      }
    }, 60_000);

    it('links no account by an address another uses unconfirmed in other letter case, naming both, and links each by its id', async () => {
      const suffix = randomBytes(6).toString('hex');
      const loose = await account(
        'Case.Person@example.com',
        null,
        false,
        `00000000-0000-4000-8000-${suffix}`,
      );
      const holder = await account(
        'case.person@example.com',
        null,
        true,
        `ffffffff-0000-4000-8000-${suffix}`,
      );
      expect(await run(['CASE.person@example.com', 'sub-case'])).toEqual({
        code: 1,
        out: [
          '2 accounts use case.person@example.com, so nothing was changed. Check who asked, then pass the id of the account you mean:',
          `  ${loose}  not confirmed; signs in with nothing`,
          `  ${holder}  confirmed; signs in with nothing`,
          '',
        ].join('\n'),
      });
      expect([await subjectsOf(holder), await subjectsOf(loose)]).toEqual([[], []]);
      expect(await run([holder, 'sub-case'])).toEqual({
        code: 0,
        out: expect.stringContaining('Linked case.person@example.com to sub-case'),
      });
      expect([await subjectsOf(holder), await subjectsOf(loose)]).toEqual([[{ subject: 'sub-case' }], []]);
      expect(await run([loose, 'sub-case-loose'])).toEqual({
        code: 0,
        out: expect.stringContaining('Linked Case.Person@example.com to sub-case-loose'),
      });
      expect(await subjectsOf(loose)).toEqual([{ subject: 'sub-case-loose' }]);
    }, 60_000);

    it('warns at boot while an account from before single sign-on is not connected to it, naming the CLI', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      try {
        await reboot(ssoEnv());
        expect(warn.mock.calls.map((call) => String(call[0]))).toContainEqual(
          expect.stringMatching(
            /^1 account from before single sign-on is not connected to it .*sarati-link-sso --list/,
          ),
        );
      } finally {
        warn.mockRestore();
      }
    }, 60_000);

    it('reaches a Clerk-made account only once an operator connects it, never by its email', async () => {
      const clerk = await db.query<{ id: string }>(`SELECT id FROM users WHERE clerk_user_id = $1`, [
        CLERK_ID,
      ]);
      const before = await rowsCreated();
      const early = await signIn('sub-clerk-person');
      expect({ status: early.status, code: early.body.code }).toEqual({
        status: 409,
        code: 'oidc_account_exists',
      });
      expect(await rowsCreated()).toEqual(before);

      expect(await run(['clerk.person@example.com', 'sub-clerk-person'])).toEqual({
        code: 0,
        out: expect.stringContaining('Linked clerk.person@example.com to sub-clerk-person'),
      });
      const connected = await signIn('sub-clerk-person');
      expect({ status: connected.status, user: connected.body.user?.id }).toEqual({
        status: 200,
        user: clerk.rows[0]!.id,
      });
    }, 60_000);
  });
});

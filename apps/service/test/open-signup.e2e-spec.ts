import { createHash, randomBytes } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import type request from 'supertest';

import { SENDS_PER_ADDRESS_PER_HOUR } from '../src/auth/limits';
import { SHUTDOWN_WAIT_MS } from '../src/common/shutdown-deadline';
import { heldAddress } from '../src/mail/recipient';
import {
  INVITES_MAILED_PER_ORG_PER_DAY,
  INVITES_MAILED_PER_ROOT_PER_DAY,
} from '../src/orgs/invite-mail-budget';
import { PwnedRangeFake, SiteverifyFake } from './support/abuse-fakes';
import { lockProbes, pause, reached } from './support/lock-probes';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { breachedPassword, RESET_CODE_SUBJECT } from './support/passwords';
import { GithubFake, GoogleFake } from './support/provider-fakes';
import { ACCOUNT_EXISTS_SUBJECT, CODE_SUBJECT, codeIn } from './support/sign-up';
import { bootSsoApp, clientAddress, from, newBinding, snapshotEnv } from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

type Provider = 'google' | 'github';

const PASSWORD = 'a-long-enough-passphrase';
const SITE_KEY = '0x4AAAAAAAe2e-site-key';
const SECRET = '0x4AAAAAAAe2e-secret-key';

const CHAIN_SPENT =
  'You and the people who share your invite chain have made as many invites as you can today, across your organizations. Try again later, or share an invite link you already made.';

const sha1 = (text: string): string => createHash('sha1').update(text, 'utf8').digest('hex').toUpperCase();
const freshPassword = (): string => `pass-${randomBytes(8).toString('hex')}`;

/** Who may make an account on an instance OPEN_SIGNUP opens: every public door admits a stranger, past the allow-list, the throwaway-domain list, one account per mailbox and the bot check, and a closed instance admits none (constitution row 20; e2e, loopback Google, GitHub, siteverify, HIBP and SMTP fakes, isolated DBs). */
describe('open sign-up (e2e, isolated DB)', () => {
  const google = new GoogleFake();
  const github = new GithubFake();
  const siteverify = new SiteverifyFake();
  const pwned = new PwnedRangeFake();
  let catcher: MailCatcher;
  let app: INestApplication;
  let db: Client;
  let restoreEnv: () => void;
  const probes = lockProbes(
    () => app,
    () => db,
  );

  const base = (): Record<string, string> => ({
    AUTH_GOOGLE_CLIENT_ID: google.clientId,
    AUTH_GOOGLE_CLIENT_SECRET: google.clientSecret,
    AUTH_GOOGLE_ISSUER: google.issuer,
    AUTH_GITHUB_CLIENT_ID: github.clientId,
    AUTH_GITHUB_CLIENT_SECRET: github.clientSecret,
    AUTH_GITHUB_URL: github.webUrl,
    AUTH_GITHUB_API_URL: github.apiUrl,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(catcher.port),
    EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
    PWNED_PASSWORDS_URL: pwned.url,
  });

  async function freshInstance(env: Record<string, string>): Promise<void> {
    await app?.close();
    await db?.end();
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    app = await bootSsoApp(databaseUrl, { ...base(), ...env });
  }

  const register = (body: Record<string, unknown>, address = clientAddress()): request.Test =>
    from(app, address)
      .post('/api/auth/local/register')
      .send({ password: PASSWORD, ...body });

  /** A password sign-up confirmed by the code mailed to the address it holds: the verify answer. */
  async function signUpByPassword(
    email: string,
    extra: Record<string, unknown> = {},
  ): Promise<request.Response> {
    const pending = await register({ email, ...extra }).expect(202);
    const mail = await catcher.to(heldAddress(email), CODE_SUBJECT);
    return from(app)
      .post('/api/auth/local/register/verify')
      .send({ challenge_id: pending.body.challenge_id as string, code: codeIn(mail) })
      .expect(201);
  }

  const fake = (provider: Provider): GoogleFake | GithubFake => (provider === 'google' ? google : github);

  /** A Google or GitHub sign-in started from `address`, carrying `body`, and answered by the provider as `login`; `complete` finishes it. */
  async function begunAt(
    provider: Provider,
    login: string,
    body: Record<string, unknown> = {},
  ): Promise<{ address: string; complete: () => request.Test }> {
    const address = clientAddress();
    const { binding, bindingHash } = newBinding();
    const started = await from(app, address)
      .post(`/api/auth/${provider}/start`)
      .send({ binding_hash: bindingHash, ...body })
      .expect(200);
    const back = await fake(provider).authorize(started.body.authorize_url as string, login);
    const iss = back.get('iss');
    const complete = () =>
      from(app, address)
        .post(`/api/auth/${provider}/complete`)
        .send({
          code: back.get('code'),
          state: back.get('state'),
          binding,
          ...(iss === null ? {} : { iss }),
        });
    return { address, complete };
  }

  /** A Google or GitHub sign-in from start to complete as `login`, carrying `body` to start: the complete answer. */
  async function viaProvider(
    provider: Provider,
    login: string,
    body: Record<string, unknown> = {},
  ): Promise<request.Response> {
    return (await begunAt(provider, login, body)).complete();
  }

  const refusal = (res: request.Response) => ({ status: res.status, code: res.body.code as unknown });
  /** A refusal of an invite, and whether it says the address may still make an account of its own. */
  const inviteRefusal = (res: request.Response) => ({
    ...refusal(res),
    own_account: res.body.own_account as unknown,
  });

  /** `test` sent now, rather than when it is first awaited. */
  const sent = (test: request.Test): Promise<request.Response> =>
    new Promise((resolve, reject) => {
      test.then(resolve, reject);
    });

  const users = async (): Promise<number> =>
    (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM users`)).rows[0]!.n;

  async function orgOf(token: string, name = `Org ${randomBytes(3).toString('hex')}`): Promise<string> {
    const made = await from(app)
      .post('/api/orgs')
      .set('Authorization', `Bearer ${token}`)
      .send({ name })
      .expect(201);
    return made.body.id as string;
  }

  async function inviteFrom(token: string, email: string, orgId?: string): Promise<string> {
    const org = orgId ?? (await orgOf(token));
    const invite = await from(app)
      .post(`/api/orgs/${org}/invites`)
      .set('Authorization', `Bearer ${token}`)
      .send({ email, role: 'member' })
      .expect(201);
    return invite.body.token as string;
  }

  /** An invite from `token` to `email` that has expired. */
  async function lapsedInvite(token: string, email: string): Promise<string> {
    const invite = await inviteFrom(token, email);
    await db.query(`UPDATE org_invites SET expires_at = now() - interval '1 minute' WHERE token = $1`, [
      invite,
    ]);
    return invite;
  }

  const addGoogle = (login: string, email: string): void => {
    google.add(login, { email, name: login });
  };
  const addGithub = (login: string, email: string): void => {
    github.add(login, [{ email, primary: true, verified: true, visibility: null }]);
  };

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    catcher = await startMailCatcher();
    await Promise.all([google.start(), github.start(), siteverify.start(), pwned.start()]);
  });

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await Promise.all([google.stop(), github.stop(), siteverify.stop(), pwned.stop(), catcher.close()]);
    restoreEnv();
  });

  describe('with OPEN_SIGNUP off', () => {
    let owner = '';
    beforeAll(async () => {
      await freshInstance({});
      owner = (await register({ email: 'owner@closed.example' }).expect(201)).body.token as string;
    });

    it('says no door is open and no bot check runs', async () => {
      const status = await from(app).get('/api/auth/local/status').expect(200);
      expect(status.body).toMatchObject({ open_signup: [], bot_check: null });
    });

    it('refuses a stranger at every public door, making no account', async () => {
      const before = await users();
      expect(refusal(await register({ email: 'stranger@closed.example' }))).toEqual({
        status: 403,
        code: 'signup_closed',
      });
      addGoogle('closed-g', 'stranger.g@closed.example');
      expect(refusal(await viaProvider('google', 'closed-g'))).toEqual({
        status: 403,
        code: 'signup_closed',
      });
      addGithub('closed-h', 'stranger.h@closed.example');
      expect(refusal(await viaProvider('github', 'closed-h'))).toEqual({
        status: 403,
        code: 'signup_closed',
      });
      expect(await users()).toBe(before);
    });

    it('refuses a stranger carrying an invite sent to another address, at every door', async () => {
      const token = await inviteFrom(owner, 'invited@closed.example');
      const before = await users();
      const byPassword = await register({ email: 'other@closed.example', invite_token: token });
      expect(inviteRefusal(byPassword)).toEqual({ status: 403, code: 'signup_closed', own_account: false });
      expect(byPassword.body.detail).not.toContain('account of your own');
      addGoogle('closed-g2', 'other.g@closed.example');
      expect(inviteRefusal(await viaProvider('google', 'closed-g2', { invite_token: token }))).toEqual({
        status: 403,
        code: 'invite_email_mismatch',
        own_account: false,
      });
      addGithub('closed-h2', 'other.h@closed.example');
      expect(inviteRefusal(await viaProvider('github', 'closed-h2', { invite_token: token }))).toEqual({
        status: 403,
        code: 'invite_email_mismatch',
        own_account: false,
      });
      expect(await users()).toBe(before);
    });

    it('admits an invited throwaway address, and asks Have I Been Pwned nothing', async () => {
      const token = await inviteFrom(owner, 'guest@mailinator.com');
      const made = await signUpByPassword('guest@mailinator.com', { invite_token: token });
      expect(made.body.user.email).toBe('guest@mailinator.com');
      expect(pwned.asked).toEqual([]);
    });
  });

  describe('with OPEN_SIGNUP on', () => {
    let owner = '';
    beforeAll(async () => {
      pwned.asked.length = 0;
      await freshInstance({ OPEN_SIGNUP: 'true' });
      owner = (await register({ email: 'owner@open.example' }).expect(201)).body.token as string;
    });

    it('says every door it opens, and no bot check', async () => {
      const status = await from(app).get('/api/auth/local/status').expect(200);
      expect(status.body).toMatchObject({
        open_signup: ['password', 'google', 'github'],
        open_signup_narrowed: false,
        bot_check: null,
      });
    });

    it('admits a stranger by password only once the emailed code proves the address, into a workspace of their own', async () => {
      const before = await users();
      const pending = await register({ email: 'Stranger@Open.example' }).expect(202);
      expect(await users()).toBe(before);
      const mail = await catcher.to('stranger@open.example', CODE_SUBJECT);
      const made = await from(app)
        .post('/api/auth/local/register/verify')
        .send({ challenge_id: pending.body.challenge_id as string, code: codeIn(mail) })
        .expect(201);
      expect(made.body.user.email).toBe('stranger@open.example');
      expect(made.body.joined_org_id).toBeUndefined();
      const orgs = await from(app)
        .get('/api/orgs')
        .set('Authorization', `Bearer ${made.body.token as string}`);
      expect(orgs.body.orgs).toEqual([expect.objectContaining({ is_personal: true })]);
    });

    it('admits a stranger with Google and with GitHub', async () => {
      addGoogle('open-g', 'stranger.g@open.example');
      const byGoogle = await viaProvider('google', 'open-g');
      expect([byGoogle.status, byGoogle.body.user.email]).toEqual([200, 'stranger.g@open.example']);
      addGithub('open-h', 'Stranger.H@Open.example');
      const byGithub = await viaProvider('github', 'open-h');
      expect([byGithub.status, byGithub.body.user.email]).toEqual([200, 'stranger.h@open.example']);
    });

    it('refuses a throwaway domain, or one below it, at every door, and an invite to one, the same whether or not an account holds it', async () => {
      await db.query(
        `INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
         VALUES (gen_random_uuid(), 'held@yopmail.com', 'x', true, now(), now())`,
      );
      const before = await users();
      const held = await register({ email: 'held@yopmail.com' });
      const unheld = await register({ email: 'new@yopmail.com' });
      expect(refusal(held)).toEqual({ status: 422, code: 'email_not_allowed' });
      expect(held.body).toEqual(unheld.body);
      expect(refusal(await register({ email: 'x@eu.mailinator.com' }))).toEqual({
        status: 422,
        code: 'email_not_allowed',
      });
      addGoogle('open-g-throwaway', 'bot@mailinator.com');
      expect(refusal(await viaProvider('google', 'open-g-throwaway'))).toEqual({
        status: 422,
        code: 'email_not_allowed',
      });
      addGithub('open-h-throwaway', 'bot@guerrillamail.com');
      expect(refusal(await viaProvider('github', 'open-h-throwaway'))).toEqual({
        status: 422,
        code: 'email_not_allowed',
      });
      const token = await inviteFrom(owner, 'invitee@mailinator.com');
      expect(refusal(await register({ email: 'invitee@mailinator.com', invite_token: token }))).toEqual({
        status: 422,
        code: 'email_not_allowed',
      });
      const lapsed = await register({
        email: 'late@mailinator.com',
        invite_token: await lapsedInvite(owner, 'late@mailinator.com'),
      });
      expect(inviteRefusal(lapsed)).toEqual({ status: 403, code: 'signup_closed', own_account: false });
      expect(lapsed.body.detail).not.toContain('account of your own');
      addGoogle('open-g-throwaway-invited', 'bot@yopmail.com');
      expect(
        inviteRefusal(await viaProvider('google', 'open-g-throwaway-invited', { invite_token: token })),
      ).toEqual({ status: 403, code: 'invite_email_mismatch', own_account: false });
      expect(await users()).toBe(before);
    });

    it('holds a Gmail mailbox under every spelling of it: dots, a +tag and googlemail.com find the account that has it', async () => {
      const held = await signUpByPassword('J.Smith@gmail.com');
      expect(held.body.user.email).toBe('j.smith@gmail.com');
      const before = await users();

      const again = await register({ email: 'JSmith+promo@googlemail.com' });
      const unheld = await register({ email: `fresh-${randomBytes(3).toString('hex')}@open.example` });
      expect([again.status, Object.keys(again.body).sort()]).toEqual([202, Object.keys(unheld.body).sort()]);
      const notice = await catcher.to('jsmith+promo@googlemail.com', ACCOUNT_EXISTS_SUBJECT);
      expect(notice.text).toContain(
        'Its mailbox already has one, as j.smith@gmail.com, so no new account was made.',
      );
      expect(notice.text).toContain('Sign in as j.smith@gmail.com with your password.');
      expect(notice.text).not.toMatch(/^\d{6}\r?$/m);

      addGoogle('open-g-gmail', 'jsmith@gmail.com');
      const byGoogle = await viaProvider('google', 'open-g-gmail');
      expect([byGoogle.status, byGoogle.body.code, byGoogle.body.ways_in]).toEqual([
        409,
        'oidc_account_exists',
        ['password'],
      ]);
      addGithub('open-h-gmail', 'j.s.mith+gh@gmail.com');
      expect(refusal(await viaProvider('github', 'open-h-gmail'))).toEqual({
        status: 409,
        code: 'oidc_account_exists',
      });
      expect(await users()).toBe(before);
    });

    it('caps a workspace at its daily invites, 429 invite_limit with how long to wait', async () => {
      addGoogle('open-g-inviter', 'inviter@open.example');
      const inviter = (await viaProvider('google', 'open-g-inviter')).body.token as string;
      const org = await orgOf(inviter, 'Busy');
      for (let i = 0; i < INVITES_MAILED_PER_ORG_PER_DAY; i++) {
        await inviteFrom(inviter, `person${i}@invitees.example`, org);
      }
      const over = await from(app)
        .post(`/api/orgs/${org}/invites`)
        .set('Authorization', `Bearer ${inviter}`)
        .send({ email: 'one-too-many@invitees.example', role: 'member' });
      expect([over.status, over.body.code, over.body.limit, over.body.detail]).toEqual([
        429,
        'invite_limit',
        'organization',
        `This organization has made its ${INVITES_MAILED_PER_ORG_PER_DAY} invites for today. Try again later, or share an invite link you already made.`,
      ]);
      expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
      const made = await db.query(`SELECT 1 FROM org_invites WHERE org_id = $1`, [org]);
      expect(made.rowCount).toBe(INVITES_MAILED_PER_ORG_PER_DAY);

      const elsewhere = await orgOf(inviter, 'Quiet');
      const chain = await from(app)
        .post(`/api/orgs/${elsewhere}/invites`)
        .set('Authorization', `Bearer ${inviter}`)
        .send({ email: 'first-here@invitees.example', role: 'member' });
      expect([chain.status, chain.body.code, chain.body.limit, chain.body.detail]).toEqual([
        429,
        'invite_limit',
        'invite_chain',
        CHAIN_SPENT,
      ]);
    });

    it('tells someone an invite signed up that their invite chain spent its daily invites, though they made none', async () => {
      addGoogle('chain-root', 'root@chain.example');
      const root = (await viaProvider('google', 'chain-root')).body.token as string;
      const [first, second] = [await orgOf(root, 'Chain A'), await orgOf(root, 'Chain B')];
      addGoogle('chain-joiner', 'joiner@chain.example');
      const joined = await viaProvider('google', 'chain-joiner', {
        invite_token: await inviteFrom(root, 'joiner@chain.example', first),
      });
      expect([joined.status, joined.body.joined_org_id]).toEqual([200, first]);
      const half = INVITES_MAILED_PER_ROOT_PER_DAY / 2;
      for (let i = 1; i < half; i++) await inviteFrom(root, `a${i}@chain-invitees.example`, first);
      for (let i = 0; i < half; i++) await inviteFrom(root, `b${i}@chain-invitees.example`, second);

      const joiner = joined.body.token as string;
      const refused = await from(app)
        .post(`/api/orgs/${await orgOf(joiner, 'Chain C')}/invites`)
        .set('Authorization', `Bearer ${joiner}`)
        .send({ email: 'first-of-mine@chain-invitees.example', role: 'member' });
      expect([refused.status, refused.body.code, refused.body.limit, refused.body.detail]).toEqual([
        429,
        'invite_limit',
        'invite_chain',
        CHAIN_SPENT,
      ]);
    });

    it('refuses a password Have I Been Pwned counts, wherever one is set or rechecked, sending it only five hex digits of the hash', async () => {
      const breached = `hibp-hit-${randomBytes(6).toString('hex')}`;
      pwned.breach(sha1(breached));
      pwned.asked.length = 0;

      expect(refusal(await register({ email: 'hit@open.example', password: breached }))).toEqual({
        status: 400,
        code: 'password_breached',
      });
      const mine = freshPassword();
      const ok = await signUpByPassword('miss@open.example', { password: mine });
      const change = await from(app)
        .post('/api/account/password')
        .set('Authorization', `Bearer ${ok.body.token as string}`)
        .send({ current_password: mine, new_password: breached });
      expect(refusal(change)).toEqual({ status: 400, code: 'password_breached' });

      const reset = await from(app)
        .post('/api/auth/local/password-reset')
        .send({ email: 'miss@open.example' });
      const code = codeIn(await catcher.to('miss@open.example', RESET_CODE_SUBJECT));
      const completed = await from(app)
        .post('/api/auth/local/password-reset/complete')
        .send({ challenge_id: reset.body.challenge_id as string, code, new_password: breached });
      expect(refusal(completed)).toEqual({ status: 400, code: 'password_breached' });

      const known = freshPassword();
      await signUpByPassword('recheck@open.example', { password: known });
      pwned.breach(sha1(known));
      await db.query(
        `UPDATE users SET password_checked_at = now() - interval '8 days' WHERE email = 'recheck@open.example'`,
      );
      const signIn = await from(app)
        .post('/api/auth/local/login')
        .send({ email: 'recheck@open.example', password: known });
      expect(refusal(signIn)).toEqual({ status: 403, code: 'password_breached' });

      expect(pwned.asked.length).toBeGreaterThanOrEqual(5);
      for (const asked of pwned.asked) {
        expect(asked.path).toMatch(/^\/range\/[0-9A-F]{5}$/);
        expect(asked.headers['add-padding']).toBe('true');
        expect(asked.body).toBe('');
      }
      const sent = JSON.stringify(pwned.asked);
      for (const password of [breached, known]) {
        expect(sent).not.toContain(sha1(password).slice(5));
        expect(sent).not.toContain(password);
      }
    });

    it('lets a password through while Have I Been Pwned is down, the bundled list still refusing', async () => {
      pwned.down = true;
      const unchecked = `hibp-down-${randomBytes(6).toString('hex')}`;
      pwned.breach(sha1(unchecked));
      const asked = pwned.asked.length;
      await register({ email: 'outage@open.example', password: unchecked }).expect(202);
      expect(pwned.asked).toHaveLength(asked + 1);
      expect(pwned.asked.at(-1)?.path).toMatch(/^\/range\/[0-9A-F]{5}$/);
      expect(
        refusal(await register({ email: 'outage2@open.example', password: breachedPassword() })),
      ).toEqual({
        status: 400,
        code: 'password_breached',
      });
      pwned.down = false;
    });

    it('counts every spelling of a mailbox against its one budget of codes, from any network', async () => {
      for (let i = 0; i < SENDS_PER_ADDRESS_PER_HOUR; i++) {
        await register({ email: i % 2 ? `v.ictim+${i}@googlemail.com` : `victim+${i}@gmail.com` }).expect(
          202,
        );
      }
      expect(refusal(await register({ email: 'Victim@Gmail.com' }))).toEqual({
        status: 429,
        code: 'too_many_codes',
      });
      const keyed = await db.query<{ mailbox: string }>(
        `SELECT DISTINCT mailbox FROM email_challenges WHERE email LIKE '%ictim%'`,
      );
      expect(keyed.rows).toEqual([{ mailbox: 'victim@gmail.com' }]);
    });

    describe('one account per mailbox while two admissions race', () => {
      const atMailbox = async (mailbox: string): Promise<string[]> =>
        (
          await db.query<{ email: string }>(
            `SELECT email FROM users WHERE canonical_email(email) = canonical_email($1) ORDER BY email COLLATE "C"`,
            [mailbox],
          )
        ).rows.map((row) => row.email);

      async function pendingCode(email: string): Promise<{ challenge_id: string; code: string }> {
        const pending = await register({ email }).expect(202);
        const mail = await catcher.to(email, CODE_SUBJECT);
        return { challenge_id: pending.body.challenge_id as string, code: codeIn(mail) };
      }

      const verify = (pending: { challenge_id: string; code: string }): Promise<request.Response> =>
        sent(from(app).post('/api/auth/local/register/verify').send(pending));

      /** `second` parked on the admission lock while `first` holds its new account uncommitted, then both let go. */
      async function raced(
        first: () => Promise<request.Response>,
        second: () => Promise<request.Response>,
      ): Promise<[request.Response, request.Response]> {
        const gate = probes.gateEmits('user.provisioned', 'after');
        try {
          const one = first();
          await reached(gate.arrived(0), 'the first admission');
          const two = second();
          await probes.lockWaiters(1);
          gate.release(0);
          gate.release(1);
          return await Promise.all([one, two]);
        } finally {
          gate.restore();
        }
      }

      it('makes one account when the codes for two spellings of one Gmail mailbox are entered at once', async () => {
        const a = await pendingCode('pat.lee@gmail.com');
        const b = await pendingCode('patlee+x@googlemail.com');
        const [one, two] = await raced(
          () => verify(a),
          () => verify(b),
        );
        expect([one.status, two.status, two.body.code]).toEqual([201, 409, 'email_taken']);
        expect(await atMailbox('patlee@gmail.com')).toEqual(['pat.lee@gmail.com']);
      });

      it('makes one account when a GitHub first sign-in at another spelling races a password sign-up', async () => {
        const a = await pendingCode('kim.ray@gmail.com');
        addGithub('race-h', 'k.i.m.r.a.y+gh@gmail.com');
        const address = clientAddress();
        const { binding, bindingHash } = newBinding();
        const started = await from(app, address)
          .post('/api/auth/github/start')
          .send({ binding_hash: bindingHash })
          .expect(200);
        const back = await github.authorize(started.body.authorize_url as string, 'race-h');
        const [one, two] = await raced(
          () => verify(a),
          () =>
            sent(
              from(app, address)
                .post('/api/auth/github/complete')
                .send({ code: back.get('code'), state: back.get('state'), binding }),
            ),
        );
        expect([one.status, two.status, two.body.code]).toEqual([201, 409, 'oidc_account_exists']);
        expect(await atMailbox('kimray@gmail.com')).toEqual(['kim.ray@gmail.com']);
      });

      it('makes one account when the codes for two spellings are entered one after the other', async () => {
        const a = await pendingCode('sam.fox@gmail.com');
        const b = await pendingCode('samfox@gmail.com');
        const one = await verify(a);
        const two = await verify(b);
        expect([one.status, two.status, two.body.code]).toEqual([201, 409, 'email_taken']);
        expect(await atMailbox('samfox@gmail.com')).toEqual(['sam.fox@gmail.com']);
      });
    });
  });

  describe('while Have I Been Pwned trickles', () => {
    beforeAll(async () => {
      await freshInstance({ OPEN_SIGNUP: 'true' });
      await register({ email: 'owner@slow.example' }).expect(201);
      pwned.trickles = true;
    });
    afterAll(() => {
      pwned.trickles = false;
    });

    it('gives it two seconds in all, however steadily it answers, then lets the password through', async () => {
      const asked = pwned.asked.length;
      const began = Date.now();
      await register({ email: 'slow-range@slow.example', password: freshPassword() }).expect(202);
      expect(Date.now() - began).toBeLessThan(5_000);
      expect(pwned.asked).toHaveLength(asked + 1);
    });
  });

  describe('with OPEN_SIGNUP on and no mail', () => {
    let stranger = '';
    beforeAll(async () => {
      await freshInstance({ OPEN_SIGNUP: 'true', SMTP_HOST: '', SMTP_PORT: '', EMAIL_FROM: '' });
      await register({ email: 'owner@nomail.example' }).expect(201);
      addGoogle('nomail-stranger', 'stranger@nomail.example');
      stranger = (await viaProvider('google', 'nomail-stranger')).body.token as string;
    });

    it('says only Google and GitHub are open', async () => {
      const status = await from(app).get('/api/auth/local/status').expect(200);
      expect(status.body).toMatchObject({ open_signup: ['google', 'github'], email_delivery: false });
    });

    it('makes no password account through an invite a stranger made, held or not, and the invited person still joins with Google', async () => {
      const token = await inviteFrom(stranger, 'ceo@victim.example');
      const before = await users();
      const squat = await register({
        email: 'ceo@victim.example',
        invite_token: token,
        password: freshPassword(),
      });
      expect(inviteRefusal(squat)).toEqual({ status: 403, code: 'signup_closed', own_account: true });
      expect(squat.body.detail).toContain('You can still make an account of your own another way.');
      const held = await register({
        email: 'owner+probe@nomail.example',
        invite_token: await inviteFrom(stranger, 'owner+probe@nomail.example'),
      });
      expect(held.body).toEqual(squat.body);
      expect(await users()).toBe(before);

      addGoogle('nomail-ceo', 'ceo@victim.example');
      const real = await viaProvider('google', 'nomail-ceo', { invite_token: token });
      expect([real.status, real.body.user.email, real.body.joined_org_id]).toEqual([
        200,
        'ceo@victim.example',
        expect.any(String),
      ]);
    });
  });

  describe('with OPEN_SIGNUP narrowed by SIGNUP_ALLOWED_DOMAINS', () => {
    let owner = '';
    beforeAll(async () => {
      await freshInstance({ OPEN_SIGNUP: 'true', SIGNUP_ALLOWED_DOMAINS: 'Acme.example, bücher.example' });
      owner = (await register({ email: 'owner@elsewhere.example' }).expect(201)).body.token as string;
    });

    it('says sign-up is narrowed, never to which domains', async () => {
      const status = await from(app).get('/api/auth/local/status').expect(200);
      expect(status.body).toMatchObject({
        open_signup: ['password', 'google', 'github'],
        open_signup_narrowed: true,
      });
      expect(JSON.stringify(status.body)).not.toMatch(/acme|bücher|bcher/i);
    });

    it('admits a stranger at an allowed domain in any case or form, at every door', async () => {
      expect((await signUpByPassword('Pat@ACME.example')).body.user.email).toBe('pat@acme.example');
      const idn = await signUpByPassword('Lee@BÜCHER.example');
      expect(idn.body.user.email).toBe('lee@bücher.example');
      await signUpByPassword('kim@xn--bcher-kva.example');
      addGoogle('allow-g', 'g@acme.example');
      expect((await viaProvider('google', 'allow-g')).status).toBe(200);
      addGithub('allow-h', 'H@Acme.Example');
      expect((await viaProvider('github', 'allow-h')).status).toBe(200);
    });

    it('refuses a stranger at any other domain at every door, the same whether or not an account holds the address', async () => {
      await db.query(
        `INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
         VALUES (gen_random_uuid(), 'held@other.example', 'x', true, now(), now())`,
      );
      const before = await users();
      const held = await register({ email: 'held@other.example' });
      const unheld = await register({ email: 'new@other.example' });
      expect(refusal(held)).toEqual({ status: 403, code: 'email_domain_not_allowed' });
      expect(held.body).toEqual(unheld.body);
      expect(refusal(await register({ email: 'pat@acme.example.evil.test' }))).toEqual({
        status: 403,
        code: 'email_domain_not_allowed',
      });
      addGoogle('deny-g', 'g@other.example');
      expect(refusal(await viaProvider('google', 'deny-g'))).toEqual({
        status: 403,
        code: 'email_domain_not_allowed',
      });
      addGithub('deny-h', 'h@sub.acme.example');
      expect(refusal(await viaProvider('github', 'deny-h'))).toEqual({
        status: 403,
        code: 'email_domain_not_allowed',
      });
      expect(await users()).toBe(before);
    });

    it('says a refused invite leaves an account of their own only where this address could make one', async () => {
      const refusedAt = async (email: string) =>
        register({ email, invite_token: await lapsedInvite(owner, email), password: freshPassword() });
      addGoogle('offer-held', 'kai@acme.example');
      expect((await viaProvider('google', 'offer-held')).status).toBe(200);
      const before = await users();

      const allowed = await refusedAt('q1@acme.example');
      expect(inviteRefusal(allowed)).toEqual({ status: 403, code: 'signup_closed', own_account: true });
      expect(allowed.body.detail).toContain('You can still make an account of your own another way.');
      for (const email of ['q1@two.example', 'q1@mailinator.com']) {
        const refused = await refusedAt(email);
        expect(inviteRefusal(refused)).toEqual({ status: 403, code: 'signup_closed', own_account: false });
        expect(refused.body.detail).not.toContain('account of your own');
      }

      const invite = await inviteFrom(owner, 'meant@acme.example');
      addGoogle('offer-out', 'pat@two.example');
      expect(inviteRefusal(await viaProvider('google', 'offer-out', { invite_token: invite }))).toEqual({
        status: 403,
        code: 'invite_email_mismatch',
        own_account: false,
      });
      addGithub('offer-in', 'lou@acme.example');
      expect(inviteRefusal(await viaProvider('github', 'offer-in', { invite_token: invite }))).toEqual({
        status: 403,
        code: 'invite_email_mismatch',
        own_account: true,
      });
      const held = await viaProvider('google', 'offer-held', { invite_token: invite });
      expect(refusal(held)).toEqual({ status: 403, code: 'invite_email_mismatch' });
      expect(held.body).not.toHaveProperty('own_account');
      expect(await users()).toBe(before);
    });

    it('still admits an invited person at any domain', async () => {
      const token = await inviteFrom(owner, 'guest@other.example');
      const made = await signUpByPassword('guest@other.example', { invite_token: token });
      expect(made.body.joined_org_id).toEqual(expect.any(String));
    });
  });

  describe('behind Turnstile', () => {
    beforeAll(async () => {
      siteverify.down = false;
      await freshInstance({
        OPEN_SIGNUP: 'true',
        TURNSTILE_SITE_KEY: SITE_KEY,
        TURNSTILE_SECRET_KEY: SECRET,
        TURNSTILE_VERIFY_URL: siteverify.url,
      });
    });
    afterEach(() => {
      siteverify.down = false;
      siteverify.trickles = false;
    });

    const token = (label: string): string => `${label}-${randomBytes(8).toString('hex')}`;

    it('hands the client its site key at runtime', async () => {
      const status = await from(app).get('/api/auth/local/status').expect(200);
      expect(status.body.bot_check).toEqual({ site_key: SITE_KEY });
    });

    it('admits a sign-up whose token siteverify vouches for here, for sign-up, sending the secret and the visitor’s address', async () => {
      const address = clientAddress();
      const passed = siteverify.pass(token('first'), 'sign_up');
      await register({ email: 'first@bot.example', bot_token: passed }, address).expect(201);
      const asked = JSON.parse(siteverify.asked.at(-1)!.body) as Record<string, unknown>;
      expect(asked).toEqual({
        secret: SECRET,
        response: passed,
        remoteip: address,
        idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
      });
      await signUpByPassword('second@bot.example', {
        bot_token: siteverify.pass(token('second'), 'sign_up'),
      });
    });

    it('refuses a sign-up with no token, a refused one, one solved elsewhere or for a reset, and one spent already', async () => {
      const before = await users();
      expect(refusal(await register({ email: 'a@bot.example' }))).toEqual({
        status: 400,
        code: 'bot_check_failed',
      });
      expect(refusal(await register({ email: 'a@bot.example', bot_token: token('refused') }))).toEqual({
        status: 400,
        code: 'bot_check_failed',
      });
      const elsewhere = siteverify.pass(token('elsewhere'), 'sign_up', 'evil.example');
      expect(refusal(await register({ email: 'a@bot.example', bot_token: elsewhere }))).toEqual({
        status: 400,
        code: 'bot_check_failed',
      });
      const forReset = siteverify.pass(token('reset'), 'password_reset');
      expect(refusal(await register({ email: 'a@bot.example', bot_token: forReset }))).toEqual({
        status: 400,
        code: 'bot_check_failed',
      });
      const once = siteverify.pass(token('once'), 'sign_up');
      await register({ email: 'once@bot.example', bot_token: once }).expect(202);
      const asked = siteverify.asked.length;
      expect(refusal(await register({ email: 'twice@bot.example', bot_token: once }))).toEqual({
        status: 400,
        code: 'bot_check_failed',
      });
      expect(siteverify.asked).toHaveLength(asked);
      expect(await users()).toBe(before);
    });

    it('fails closed when siteverify is down: 503 bot_check_unavailable on sign-up and on a reset request', async () => {
      siteverify.down = true;
      expect(
        refusal(
          await register({ email: 'down@bot.example', bot_token: siteverify.pass(token('down'), 'sign_up') }),
        ),
      ).toEqual({ status: 503, code: 'bot_check_unavailable' });
      const reset = await from(app)
        .post('/api/auth/local/password-reset')
        .send({
          email: 'first@bot.example',
          bot_token: siteverify.pass(token('down-reset'), 'password_reset'),
        });
      expect(refusal(reset)).toEqual({ status: 503, code: 'bot_check_unavailable' });
    });

    it('takes a reset request only past a check solved for a reset', async () => {
      const send = (bot_token?: string) =>
        from(app).post('/api/auth/local/password-reset').send({ email: 'first@bot.example', bot_token });
      expect(refusal(await send())).toEqual({ status: 400, code: 'bot_check_failed' });
      expect(refusal(await send(siteverify.pass(token('signup-for-reset'), 'sign_up')))).toEqual({
        status: 400,
        code: 'bot_check_failed',
      });
      await send(siteverify.pass(token('reset-ok'), 'password_reset')).expect(202);
    });

    /** The verdict a sign-in that began with `bot_token` keeps, once Cloudflare's answer to its start is in. */
    async function keptVerdict(bot_token: string): Promise<string> {
      for (let tries = 0; tries < 200; tries++) {
        const { rows } = await db.query<{ bot_verdict: string | null }>(
          'SELECT bot_verdict FROM oidc_login_states WHERE bot_token = $1',
          [bot_token],
        );
        if (rows[0]?.bot_verdict) return rows[0].bot_verdict;
        await pause(25);
      }
      throw new Error(`no verdict kept for ${bot_token}`);
    }

    it('makes a Google or GitHub account only once Cloudflare vouched for the check its sign-in began with, asked once as it began', async () => {
      addGoogle('bot-g', 'bot.g@bot.example');
      const before = await users();
      const asked = siteverify.asked.length;
      expect(refusal(await viaProvider('google', 'bot-g'))).toEqual({
        status: 400,
        code: 'bot_check_failed',
      });
      expect(siteverify.asked).toHaveLength(asked);
      expect(refusal(await viaProvider('google', 'bot-g', { bot_token: token('refused') }))).toEqual({
        status: 400,
        code: 'bot_check_failed',
      });
      siteverify.down = true;
      const down = await viaProvider('google', 'bot-g', {
        bot_token: siteverify.pass(token('down'), 'sign_up'),
      });
      expect(refusal(down)).toEqual({ status: 503, code: 'bot_check_unavailable' });
      siteverify.down = false;
      expect(await users()).toBe(before);

      const g = siteverify.pass(token('g'), 'sign_up');
      const begun = await begunAt('google', 'bot-g', { bot_token: g });
      const made = await begun.complete();
      expect([made.status, made.body.user.email]).toEqual([200, 'bot.g@bot.example']);
      expect(siteverify.asksAbout(g)).toEqual([
        {
          secret: SECRET,
          response: g,
          remoteip: begun.address,
          idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
        },
      ]);
      addGithub('bot-h', 'bot.h@bot.example');
      const byGithub = await viaProvider('github', 'bot-h', {
        bot_token: siteverify.pass(token('h'), 'sign_up'),
      });
      expect(byGithub.status).toBe(200);

      addGithub('bot-h-held', 'Bot.G+gh@bot.example');
      const settled = siteverify.asked.length;
      expect(refusal(await viaProvider('github', 'bot-h-held'))).toEqual({
        status: 409,
        code: 'oidc_account_exists',
      });
      expect(siteverify.asked).toHaveLength(settled);
    });

    it('signs an account that exists in with Google or GitHub without waiting on Cloudflare, even while its answer never comes', async () => {
      const made = await viaProvider('google', 'bot-g', {
        bot_token: siteverify.pass(token('known'), 'sign_up'),
      });
      const held = siteverify.hold();
      try {
        const began = Date.now();
        const again = await viaProvider('google', 'bot-g', {
          bot_token: siteverify.pass(token('while-held'), 'sign_up'),
        });
        await reached(held.arrived, 'the check a sign-in began with');
        expect([again.status, again.body.user.id]).toEqual([200, made.body.user.id]);
        expect(Date.now() - began).toBeLessThan(4_000);
        expect((await viaProvider('github', 'bot-h')).status).toBe(200);
      } finally {
        held.release();
      }
    });

    it('asks Cloudflare as a sign-in begins, so one that outlasts its token’s five minutes at the provider still makes the account', async () => {
      addGithub('bot-slow', 'slow.h@bot.example');
      const slow = siteverify.pass(token('slow-provider'), 'sign_up');
      const begun = await begunAt('github', 'bot-slow', { bot_token: slow });
      await reached(siteverify.answered(slow), 'siteverify answering as the sign-in began');
      siteverify.expire(slow);
      const made = await begun.complete();
      expect([made.status, made.body.user.email]).toEqual([200, 'slow.h@bot.example']);
      expect(siteverify.asksAbout(slow)).toHaveLength(1);
    });

    it('waits for a check still under way before making an account, asking nothing again', async () => {
      addGoogle('bot-wait', 'wait.g@bot.example');
      const waiting = siteverify.pass(token('waiting'), 'sign_up');
      const held = siteverify.hold();
      let settled = false;
      try {
        const begun = await begunAt('google', 'bot-wait', { bot_token: waiting });
        await reached(held.arrived, 'the check a sign-in began with');
        const completing = sent(begun.complete());
        void completing.then(() => (settled = true));
        await pause(300);
        expect(settled).toBe(false);
        held.release();
        const made = await completing;
        expect([made.status, made.body.user.email]).toEqual([200, 'wait.g@bot.example']);
        expect(siteverify.asksAbout(waiting)).toHaveLength(1);
      } finally {
        held.release();
      }
    });

    it('asks again under the same idempotency key when Cloudflare could not answer as the sign-in began, only while the token lives', async () => {
      addGoogle('bot-retry', 'retry.g@bot.example');
      siteverify.down = true;
      const retried = siteverify.pass(token('retried'), 'sign_up');
      const begun = await begunAt('google', 'bot-retry', { bot_token: retried });
      expect(await keptVerdict(retried)).toBe('unavailable');
      siteverify.down = false;
      const made = await begun.complete();
      expect([made.status, made.body.user.email]).toEqual([200, 'retry.g@bot.example']);
      const keys = siteverify.asksAbout(retried).map((asked) => asked.idempotency_key);
      expect(keys).toHaveLength(3);
      expect(new Set(keys).size).toBe(1);

      addGoogle('bot-late', 'late.g@bot.example');
      siteverify.down = true;
      const late = siteverify.pass(token('late'), 'sign_up');
      const lateBegun = await begunAt('google', 'bot-late', { bot_token: late });
      expect(await keptVerdict(late)).toBe('unavailable');
      siteverify.down = false;
      await db.query(
        `UPDATE oidc_login_states SET created_at = created_at - interval '6 minutes' WHERE bot_token = $1`,
        [late],
      );
      const before = await users();
      expect(refusal(await lateBegun.complete())).toEqual({ status: 503, code: 'bot_check_unavailable' });
      expect(siteverify.asksAbout(late)).toHaveLength(2);
      expect(await users()).toBe(before);
    });

    it('gives siteverify five seconds a try in all, however steadily it trickles, then fails closed', async () => {
      siteverify.trickles = true;
      const began = Date.now();
      const slow = await register({ email: 'slow@bot.example', bot_token: token('slow') });
      expect(refusal(slow)).toEqual({ status: 503, code: 'bot_check_unavailable' });
      expect(Date.now() - began).toBeLessThan(15_000);
    }, 30_000);
  });

  describe('stopping while Cloudflare has not answered a sign-in’s check', () => {
    it('waits for the check only until the stop’s deadline, so the service exits inside its grace', async () => {
      const stopping = await bootSsoApp(await createE2eDatabase(ADMIN_URL), {
        ...base(),
        OPEN_SIGNUP: 'true',
        TURNSTILE_SITE_KEY: SITE_KEY,
        TURNSTILE_SECRET_KEY: SECRET,
        TURNSTILE_VERIFY_URL: siteverify.url,
      });
      const held = siteverify.hold();
      let stopped: Promise<void> | null = null;
      try {
        await from(stopping)
          .post('/api/auth/github/start')
          .send({
            binding_hash: newBinding().bindingHash,
            bot_token: siteverify.pass(`stop-${randomBytes(8).toString('hex')}`, 'sign_up'),
          })
          .expect(200);
        await reached(held.arrived, 'the check a sign-in began with');
        const began = Date.now();
        await (stopped = stopping.close());
        expect(Date.now() - began).toBeLessThan(SHUTDOWN_WAIT_MS + 500);
      } finally {
        held.release();
        await (stopped ?? stopping.close());
      }
    }, 30_000);
  });
});

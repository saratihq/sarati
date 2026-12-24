import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';

import { type INestApplication, Logger } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { markDeletion } from '../src/accounts/account-deletion.sql';
import * as passwords from '../src/auth/local/password';
import { ADMISSION_LOCK_SPACE } from '../src/database/advisory-lock-spaces';
import { sqlOverClient } from '../src/database/sql-port';
import { MailDispatcher } from '../src/mail/mail-dispatcher';
import type { MailEnvelope } from '../src/mail/mailer';
import { PwnedRangeFake } from './support/abuse-fakes';
import { type Account, insertAccount, sessionFor } from './support/accounts';
import { columnsHolding } from './support/columns-holding';
import { insertApiKey } from './support/api-keys';
import { deferred, lockProbes, reached, waitingIn } from './support/lock-probes';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { OidcBrowser } from './support/oidc-browser';
import { type IdpAccount, type RealIdp, startRealIdp } from './support/oidc-idp';
import { RESET_CODE_SUBJECT, withoutPassword } from './support/passwords';
import { insertPersonalOrgs } from './support/personal-org';
import { CODE_SUBJECT, codeIn } from './support/sign-up';
import {
  REDIRECT_URI,
  SSO_SECRET_KEY,
  bootSsoApp,
  clientAddress,
  newBinding,
  snapshotEnv,
} from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const CHANGED_SUBJECT = 'Your Sarati sign-in email changed';
const ELEVEN_MINUTES_MS = 11 * 60_000;
const NEW_PASSWORD = 'a-new-passphrase-nobody-guessed';
const IDP_ACCOUNTS: Record<string, IdpAccount> = {
  'sub-follow': { email: 'follow.old@example.com', email_verified: true, name: 'Follow' },
};

/** The answer as the caller sees it, the challenge id aside. */
const shapeOf = (res: request.Response) => ({
  status: res.status,
  type: res.headers['content-type'] as unknown,
  cache: res.headers['cache-control'] as unknown,
  length: res.headers['content-length'] as unknown,
  body: res.text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>'),
});

const refusal = (res: request.Response) => ({ status: res.status, code: res.body.code as unknown });

/** Every line the service logs while `act` runs, each with every value logged on it. */
async function linesLoggedDuring(act: () => Promise<void>): Promise<string> {
  const spies = (['log', 'warn', 'error'] as const).map((level) => jest.spyOn(Logger.prototype, level));
  const shown = (value: unknown): string => (typeof value === 'string' ? value : inspect(value));
  try {
    await act();
    return spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(shown).join(' '))).join('\n');
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** Settings → Profile: a name edited as sign-up names an account, and an email changed only by a code sent to the new address, which a deletion scrubs like the current one (constitution rows 20, 29 and 31; e2e, a mail catcher and a real OpenID provider, isolated DBs). */
describe('profile: name and email (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let databaseUrl = '';
  let catcher: MailCatcher;
  let restoreEnv: () => void;
  const probes = lockProbes(
    () => app,
    () => db,
  );

  const mailEnv = (): Record<string, string> => ({
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(catcher.port),
    EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
  });

  async function freshInstance(env: Record<string, string>): Promise<void> {
    await app?.close();
    await db?.end();
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    app = await bootSsoApp(databaseUrl, env);
    jest.spyOn(app.get(AccountDeletionService), 'sweep').mockResolvedValue();
  }

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    catcher = await startMailCatcher();
  });

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await catcher.close();
    restoreEnv();
  });

  const call = (
    method: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    token?: string,
    from = clientAddress(),
  ) => {
    const req = request(app.getHttpServer())[method](path).set('X-Forwarded-For', from);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };
  const rename = (token: string, name: unknown) =>
    call('patch', '/api/account/profile', token).send({ name });
  const askChange = (token: string, newEmail: string, from?: string) =>
    call('post', '/api/account/email', token, from).send({ new_email: newEmail });
  const resendChange = (token: string, challengeId: string) =>
    call('post', '/api/account/email/resend', token).send({ challenge_id: challengeId });
  const verifyChange = (token: string, challengeId: string, code: string) =>
    call('post', '/api/account/email/verify', token).send({ challenge_id: challengeId, code });
  const me = (token: string) => call('get', '/api/auth/me', token);
  const login = (email: string, password: string) =>
    call('post', '/api/auth/local/login').send({ email, password });
  const person = (label: string): Promise<Account> => insertAccount(db, label, SSO_SECRET_KEY);
  const unique = (label: string): string => `${label}-${randomBytes(4).toString('hex')}@e2e.local`;
  const codeTo = async (email: string): Promise<string> => codeIn(await catcher.to(email, CODE_SUBJECT));
  /** Asks to move `token`'s account to `email` and reads the code sent there: the challenge and the code. */
  const changeCode = async (token: string, email: string): Promise<{ id: string; code: string }> => {
    const res = await askChange(token, email).expect(202);
    return { id: res.body.challenge_id as string, code: await codeTo(email) };
  };
  const changeTo = async (account: Account, email: string): Promise<void> => {
    const pending = await changeCode(account.session, email);
    await verifyChange(account.session, pending.id, pending.code).expect(200);
  };
  const userRow = async (id: string) =>
    (
      await db.query<{
        email: string;
        email_verified: boolean;
        former_emails: string[] | null;
        name: string;
      }>(`SELECT email, email_verified, former_emails, name FROM users WHERE id = $1`, [id])
    ).rows[0]!;
  const changeEvents = async (id: string) =>
    (
      await db.query(
        `SELECT payload FROM domain_events WHERE type = 'user.email_changed' AND subject_id = $1 ORDER BY created_at`,
        [id],
      )
    ).rows;
  const challengesTo = (email: string) =>
    db.query<{ id: string; guesses: number; consumed: boolean }>(
      `SELECT id, cardinality(guessed_at) AS guesses, consumed_at IS NOT NULL AS consumed
         FROM email_challenges WHERE email = $1 AND purpose = 'email_change' ORDER BY created_at`,
      [email],
    );
  const spent = async (challengeId: string): Promise<boolean | undefined> =>
    (
      await db.query<{ spent: boolean }>(
        `SELECT consumed_at IS NOT NULL AS spent FROM email_challenges WHERE id = $1`,
        [challengeId],
      )
    ).rows[0]?.spent;
  /** Every envelope the service hands its mail dispatcher while `act` runs, each sent on as usual. */
  async function mailDispatchedDuring(act: () => Promise<void>): Promise<MailEnvelope[]> {
    const dispatch = jest.spyOn(app.get(MailDispatcher), 'dispatch');
    try {
      await act();
      return dispatch.mock.calls.map(([envelope]) => envelope);
    } finally {
      dispatch.mockRestore();
    }
  }

  describe('on an instance that sends mail, with single sign-on at a real identity provider', () => {
    let idp: RealIdp;

    beforeAll(async () => {
      idp = await startRealIdp({ redirectUri: REDIRECT_URI, accounts: IDP_ACCOUNTS });
      await freshInstance({
        ...mailEnv(),
        LOCAL_AUTH_ENABLED: 'true',
        OIDC_ISSUER: idp.issuer,
        OIDC_CLIENT_ID: idp.clientId,
        OIDC_CLIENT_SECRET: idp.clientSecret,
      });
      await person('live-witness');
    }, 30_000);

    afterAll(async () => {
      await idp.stop();
    });

    /** A stranger's sign-up code waiting at `email`, naming no account. */
    const strangerAt = (email: string) =>
      db.query(
        `INSERT INTO email_challenges (id, purpose, email, mailbox, expires_at)
         VALUES (gen_random_uuid(), 'sign_up', $1::text, canonical_email($1::text), now() + interval '10 minutes')`,
        [email],
      );
    /** An account with no password that signs in only as `subject` at the identity provider, at `email`: its id. */
    const followingAccount = async (subject: string, email: string): Promise<string> => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
         VALUES ($1, $2, 'Follow', true, now(), now())`,
        [id, email],
      );
      await insertPersonalOrgs(db, { id: randomUUID(), userId: id, name: 'Follow' });
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, now())`,
        [id, idp.issuer, subject, email],
      );
      return id;
    };
    /** Goes through the identity provider as `subject`, which it now names `claims`: signing in, or connecting it to the account `token` is signed in to. */
    const throughIdp = async (subject: string, claims: IdpAccount, token?: string) => {
      idp.setAccounts({ [subject]: claims });
      try {
        const from = clientAddress();
        const door = token ? '/api/auth/oidc/link' : '/api/auth/oidc';
        const { binding, bindingHash } = newBinding();
        const started = await call('post', `${door}/start`, token, from)
          .send({ binding_hash: bindingHash })
          .expect(200);
        const answer = await new OidcBrowser().authorize(
          started.body.authorize_url as string,
          REDIRECT_URI,
          subject,
        );
        return await call('post', `${door}/complete`, token, from)
          .send({ code: answer.code, state: started.body.state as string, binding, iss: answer.iss })
          .expect(200);
      } finally {
        idp.setAccounts(IDP_ACCOUNTS);
      }
    };
    /** Signs `subject` in through the identity provider, which now confirms `email` for it, landing in account `id`. */
    const signInAs = async (subject: string, email: string, id: string): Promise<void> => {
      const done = await throughIdp(subject, { email, email_verified: true, name: 'Follow' });
      expect(done.body.user).toMatchObject({ id, email: email.toLowerCase() });
    };
    /** An invite `owner` sends `email` from a new workspace of its own: the workspace, the invite and its token. */
    const invited = async (owner: Account, email: string) => {
      const org = await call('post', '/api/orgs', owner.session)
        .send({ name: `Team ${randomBytes(3).toString('hex')}` })
        .expect(201);
      const id = org.body.id as string;
      const res = await call('post', `/api/orgs/${id}/invites`, owner.session)
        .send({ email, role: 'member' })
        .expect(201);
      return { org: id, invite: res.body.id as string, token: res.body.token as string };
    };
    /** A workspace whose only records of `email` are an invite `owner` sent it and then revoked. */
    const revokedIn = async (owner: Account, email: string): Promise<string> => {
      const { org, invite } = await invited(owner, email);
      await call('delete', `/api/orgs/${org}/invites/${invite}`, owner.session).expect(200);
      return org;
    };
    /** A workspace whose only records of `email` are an invite `owner` sent it, expired since, and its event. */
    const expiredIn = async (owner: Account, email: string): Promise<string> => {
      const { org, invite } = await invited(owner, email);
      await db.query(`UPDATE org_invites SET expires_at = now() - interval '1 second' WHERE id = $1`, [
        invite,
      ]);
      return org;
    };
    /** For each workspace, whether one of its events still names `email`. */
    const eventsNaming = async (email: string, orgs: string[]): Promise<boolean[]> => {
      const { rows } = await db.query<{ org: string }>(
        `SELECT DISTINCT org_id::text AS org FROM domain_events
          WHERE org_id = ANY($1::uuid[]) AND lower(payload ->> 'email') = $2`,
        [orgs, email],
      );
      return orgs.map((org) => rows.some((row) => row.org === org));
    };
    /** For each workspace, whether one of its events still names `email` or an invite there is still sent to it. */
    const naming = async (email: string, orgs: string[]): Promise<boolean[]> => {
      const { rows } = await db.query<{ org: string }>(
        `SELECT DISTINCT org_id::text AS org FROM org_invites WHERE org_id = ANY($1::uuid[]) AND lower(email) = $2`,
        [orgs, email],
      );
      return (await eventsNaming(email, orgs)).map(
        (named, i) => named || rows.some((row) => row.org === orgs[i]),
      );
    };
    /** Deletes the account through its route, confirmed by the address it holds now, and waits for its finish. */
    const deleted = async (who: { id: string; session: string }): Promise<void> => {
      await call('post', '/api/account/deletion', who.session)
        .send({ confirm_email: (await userRow(who.id)).email })
        .expect(202);
      expect(await app.get(AccountDeletionService).finish(who.id)).toBe(true);
    };
    /** The leavings `held_addresses` keeps for the account. */
    const leavings = async (id: string): Promise<string[]> =>
      (
        await db.query<{ email: string }>(
          `SELECT email FROM held_addresses WHERE user_id = $1 ORDER BY held_until`,
          [id],
        )
      ).rows.map((row) => row.email);
    /** Ana holds an address, changes away from it, and Bob confirms it: the workspaces recording it in Ana's time, between, and in Bob's. */
    const handedOver = async (label: string) => {
      const witness = await person(`${label}-witness`);
      const ana = await person(`${label}-ana`);
      const bob = await person(`${label}-bob`);
      const address = ana.email;
      const anas = [await revokedIn(witness, address), await expiredIn(witness, address)];
      await changeTo(ana, unique(`${label}-ana-now`));
      const between = [await revokedIn(witness, address)];
      await changeTo(bob, address);
      const bobs = [await revokedIn(witness, address), await expiredIn(witness, address)];
      return { witness, ana, bob, address, anas, between, bobs };
    };
    type Handover = Awaited<ReturnType<typeof handedOver>>;

    it('edits the name by the rules a sign-up names one by, with no fresh confirmation, and refuses one that is empty or too long', async () => {
      const ada = await person('rename-ada');
      const stale = await sessionFor(db, ada.id, SSO_SECRET_KEY, { verifiedAgoMs: ELEVEN_MINUTES_MS });
      const renamed = await rename(stale, '  Ada\u0000 Lovelace‮ ').expect(200);
      expect(renamed.body).toEqual({ name: 'Ada Lovelace' });
      expect(renamed.headers['cache-control']).toBe('no-store');
      expect((await me(stale).expect(200)).body.user.name).toBe('Ada Lovelace');

      const eighty = '😀'.repeat(80);
      expect((await rename(ada.session, eighty).expect(200)).body).toEqual({ name: eighty });
      for (const tooLong of ['é'.repeat(81), '😀'.repeat(81)]) {
        expect((await rename(ada.session, tooLong)).status).toBe(400);
      }
      for (const malformed of [undefined, 42, null]) {
        expect((await rename(ada.session, malformed)).status).toBe(400);
      }
      expect(refusal(await rename(ada.session, ' ​\u0007 '))).toEqual({
        status: 422,
        code: 'name_required',
      });
      expect((await userRow(ada.id)).name).toBe(eighty);
    });

    it('takes a session only on every profile route, never an API key', async () => {
      const fay = await person('profile-key');
      const key = await insertApiKey(db, fay.id, fay.personalOrg);
      for (const res of [
        await rename(key, 'Key Name'),
        await askChange(key, unique('key-new')),
        await resendChange(key, randomUUID()),
        await verifyChange(key, randomUUID(), '123456'),
      ]) {
        expect(refusal(res)).toEqual({ status: 403, code: 'session_required' });
      }
      await call('patch', '/api/account/profile').send({ name: 'Nobody' }).expect(401);
      expect(await userRow(fay.id)).toMatchObject({ email: fay.email, name: fay.name });
    });

    it('says whether the address is confirmed beside how the account signs in', async () => {
      const gus = await person('me-confirmed');
      expect((await me(gus.session).expect(200)).body).toMatchObject({
        email_verified: true,
        sign_in: { password: true },
      });
      await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [gus.id]);
      expect((await me(gus.session).expect(200)).body.email_verified).toBe(false);
    });

    const vouched = (label: string, email?: string): Promise<Account> =>
      insertAccount(db, label, SSO_SECRET_KEY, { vouched: true, ...(email ? { email } : {}) });
    const standing = async (id: string) =>
      (await db.query(`SELECT email_verified, email_vouched FROM users WHERE id = $1`, [id]))
        .rows[0] as unknown;
    const keptLeavings = async (id: string) =>
      (await db.query(`SELECT email FROM held_addresses WHERE user_id = $1`, [id])).rows;

    it('says an address is vouched beside whether it is confirmed', async () => {
      const val = await vouched('me-vouched');
      expect((await me(val.session).expect(200)).body).toMatchObject({
        email_verified: false,
        email_vouched: true,
      });
      const kit = await person('me-not-vouched');
      expect((await me(kit.session).expect(200)).body).toMatchObject({
        email_verified: true,
        email_vouched: false,
      });
    });

    it('confirms a vouched address by its emailed code, ending the vouch, and refuses it email_taken only once its code is entered when another account holds it confirmed', async () => {
      const vic = await vouched('confirm-vic');
      const asked = await askChange(vic.session, vic.email.toUpperCase()).expect(202);
      const codeMail = await catcher.to(vic.email, CODE_SUBJECT);
      expect(codeMail.text).toContain('Confirm your email');
      expect(codeMail.text).toContain('Enter this code in Sarati to confirm this address on your account.');
      const confirmed = await verifyChange(vic.session, asked.body.challenge_id as string, codeIn(codeMail));
      expect({ status: confirmed.status, body: confirmed.body }).toEqual({
        status: 200,
        body: { email: vic.email },
      });
      expect(await standing(vic.id)).toEqual({ email_verified: true, email_vouched: false });
      expect((await me(vic.session).expect(200)).body).toMatchObject({
        email_verified: true,
        email_vouched: false,
      });
      expect(await userRow(vic.id)).toMatchObject({ email: vic.email, former_emails: null });
      expect(await changeEvents(vic.id)).toEqual([]);
      expect(
        (
          await db.query(
            `SELECT payload FROM domain_events WHERE type = 'user.email_confirmed' AND subject_id = $1`,
            [vic.id],
          )
        ).rows,
      ).toEqual([{ payload: { source: 'code' } }]);
      expect(await keptLeavings(vic.id)).toEqual([]);
      expect(
        catcher.messages.filter((m) => m.to.includes(vic.email) && m.subject === CHANGED_SUBJECT),
      ).toEqual([]);
      expect(refusal(await askChange(vic.session, vic.email))).toEqual({
        status: 422,
        code: 'email_unchanged',
      });

      const wes = await vouched('confirm-wes');
      await insertAccount(db, 'confirm-wes-prover', SSO_SECRET_KEY, { email: wes.email });
      const overridden = await changeCode(wes.session, wes.email);
      expect(refusal(await verifyChange(wes.session, overridden.id, overridden.code))).toEqual({
        status: 409,
        code: 'email_taken',
      });
      expect(await standing(wes.id)).toEqual({ email_verified: false, email_vouched: true });
    });

    it('tells the old address of a vouched account no account overrides where it went and keeps its leaving, and an overridden one neither', async () => {
      const ike = await vouched('leaving-ike');
      const ikeNow = unique('leaving-ike-now');
      await changeTo(ike, ikeNow);
      expect(await userRow(ike.id)).toMatchObject({
        email: ikeNow,
        email_verified: true,
        former_emails: [ike.email],
      });
      expect(await standing(ike.id)).toEqual({ email_verified: true, email_vouched: false });
      expect(await keptLeavings(ike.id)).toEqual([{ email: ike.email }]);
      expect((await catcher.to(ike.email, CHANGED_SUBJECT)).text).toContain(
        'now signs in with l***@e2e.local',
      );

      const jan = await vouched('leaving-jan');
      await insertAccount(db, 'leaving-jan-prover', SSO_SECRET_KEY, { email: jan.email });
      const janNow = unique('leaving-jan-now');
      const mailed = await mailDispatchedDuring(() => changeTo(jan, janNow));
      expect(mailed.map(({ purpose, to }) => ({ purpose, to }))).toEqual([
        { purpose: 'email_change_code', to: janNow },
      ]);
      expect(await userRow(jan.id)).toMatchObject({
        email: janNow,
        email_verified: true,
        former_emails: null,
      });
      expect(await standing(jan.id)).toEqual({ email_verified: true, email_vouched: false });
      expect(await keptLeavings(jan.id)).toEqual([]);
    });

    it('signs a vouched account in by password again once the account that confirmed its address moves off it, and once a later one that confirmed it is marked deleted', async () => {
      const val = await vouched('back-val');
      const signIn = async (password: string): Promise<unknown> => {
        const res = await login(val.email, password);
        return res.status === 200 ? res.body.user.id : res.body.code;
      };
      expect(await signIn(val.password)).toBe(val.id);

      const first = await person('back-first');
      await changeTo(first, val.email);
      expect([await signIn(val.password), await signIn(first.password)]).toEqual([
        'invalid_credentials',
        first.id,
      ]);
      await changeTo(first, unique('back-first-now'));
      expect(await signIn(val.password)).toBe(val.id);

      const second = await person('back-second');
      await changeTo(second, val.email);
      expect(await signIn(val.password)).toBe('invalid_credentials');
      await call('post', '/api/account/deletion', second.session)
        .send({ confirm_email: val.email })
        .expect(202);
      expect(await signIn(val.password)).toBe(val.id);
      expect(await app.get(AccountDeletionService).finish(second.id)).toBe(true);
      expect(await signIn(val.password)).toBe(val.id);
      expect(await standing(val.id)).toEqual({ email_verified: false, email_vouched: true });
    });

    const changePassword = (account: Account, current: string, next: string) =>
      call('post', '/api/account/password', account.session).send({
        current_password: current,
        new_password: next,
      });
    /** Changes the password; the account's session goes on under the id the answer gives it. */
    const passwordChanged = async (account: Account): Promise<void> => {
      const res = await changePassword(account, account.password, NEW_PASSWORD).expect(200);
      account.session = res.body.token as string;
    };
    const reverify = (account: Account, password: string) =>
      call('post', '/api/auth/session/reverify', account.session).send({ password });
    /** `account` in a session signed in a minute before, for the tries its first may not send within one minute. */
    const inAnotherSession = async (account: Account): Promise<Account> => ({
      ...account,
      session: await sessionFor(db, account.id, SSO_SECRET_KEY, { verifiedAgoMs: 60_000 }),
    });
    /** The password notices dispatched while `account` changes its password from Settings, gives 10 wrong current passwords in another session, then 10 wrong ones to sign in. */
    const passwordNotices = async (account: Account): Promise<Array<{ purpose: string; to: string }>> => {
      const mailed = await mailDispatchedDuring(async () => {
        await passwordChanged(account);
        const guessing = await inAnotherSession(account);
        for (let i = 0; i < 10; i++)
          await changePassword(guessing, 'not-the-current-passphrase', `${NEW_PASSWORD}-2`).expect(
            i < 9 ? 400 : 429,
          );
        for (let i = 0; i < 10; i++) await login(account.email, `a-wrong-guess-${i}`).expect(401);
      });
      const notices = ['password_changed', 'confirm_paused', 'sign_in_paused'];
      return mailed
        .filter(({ purpose, ref }) => ref === account.id && notices.includes(purpose))
        .map(({ purpose, to }) => ({ purpose, to }));
    };
    /** An account whose address is not its own, and the account password sign-in at that address reaches. */
    interface NotOwn {
      account: Account;
      holder: Account;
    }
    /** A letter-case twin as migration 043 left it, its password and session kept and its address demoted to unconfirmed, beside the account holding that address confirmed. */
    const demotedTwin = async (label: string): Promise<NotOwn> => {
      const tag = `${label.toUpperCase()}-${randomBytes(4).toString('hex')}@e2e.local`;
      const account = await insertAccount(db, label, SSO_SECRET_KEY, { email: tag });
      await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [account.id]);
      const holder = await insertAccount(db, `${label}-holder`, SSO_SECRET_KEY, { email: tag.toLowerCase() });
      return { account, holder };
    };
    /** A vouched account, and the account a real email change then confirms its address onto. */
    const overriddenVouch = async (label: string): Promise<NotOwn> => {
      const account = await vouched(label);
      const holder = await person(`${label}-prover`);
      await changeTo(holder, account.email);
      return { account, holder };
    };

    it('emails a vouched account that its password changed, or confirming it is you or its password sign-in paused, while its address is its own, and none of these while another account holds the address confirmed', async () => {
      const own = await vouched('notice-own');
      expect(await passwordNotices(own)).toEqual([
        { purpose: 'password_changed', to: own.email },
        { purpose: 'confirm_paused', to: own.email },
        { purpose: 'sign_in_paused', to: own.email },
      ]);

      const overridden = await vouched('notice-overridden');
      await changeTo(await person('notice-prover'), overridden.email);
      expect((await login(overridden.email, overridden.password)).body.code).toBe('invalid_credentials');
      expect(await passwordNotices(overridden)).toEqual([]);
    });

    it('emails an account holding its address neither confirmed nor vouched for, as migration 043 left a letter-case twin, neither that its password changed nor that confirming it is you or signing in paused', async () => {
      const { account } = await demotedTwin('notice-twin');
      expect(await standing(account.id)).toEqual({ email_verified: false, email_vouched: false });
      expect(await passwordNotices(account)).toEqual([]);
    });

    it('counts the passwords an account whose address is not its own confirms it is you or changes its password with against its session alone, so they neither pause password sign-in at the address nor clear its count: a vouched account another account overrides, and a letter-case twin migration 043 demoted', async () => {
      const wrongAt = async (email: string, times: number): Promise<number[]> => {
        const statuses: number[] = [];
        for (let i = 0; i < times; i++) statuses.push((await login(email, `a-wrong-guess-${i}`)).status);
        return statuses;
      };
      for (const [kind, make] of [
        ['vouch', overriddenVouch],
        ['twin', demotedTwin],
      ] as const) {
        const alone = await make(`count-alone-${kind}`);
        const mailed = await mailDispatchedDuring(async () => {
          for (let i = 0; i < 10; i++)
            await reverify(alone.account, `a-wrong-guess-${i}`).expect(i < 9 ? 401 : 429);
        });
        expect(mailed.filter(({ purpose }) => purpose.endsWith('_paused'))).toEqual([]);
        await reverify(await inAnotherSession(alone.account), alone.account.password).expect(200);
        expect((await login(alone.account.email, alone.holder.password)).body.user?.id).toBe(alone.holder.id);

        const guessed = await make(`count-guessed-${kind}`);
        expect(await wrongAt(guessed.account.email, 4)).toEqual(Array(4).fill(401));
        await reverify(guessed.account, guessed.account.password).expect(200);
        expect(await wrongAt(guessed.account.email, 4)).toEqual(Array(4).fill(401));
        await passwordChanged(guessed.account);
        expect(await wrongAt(guessed.account.email, 2)).toEqual(Array(2).fill(401));
        expect((await login(guessed.account.email, guessed.holder.password)).body.code).toBe(
          'invalid_credentials',
        );
        await reverify(guessed.account, NEW_PASSWORD).expect(200);
      }
    }, 60_000);

    /** Holds the first check of `password`, once its turn is counted and before it is judged, until released. */
    const holdJudging = (password: string) => {
      const arrived = deferred();
      const released = deferred();
      const judge = passwords.verifyPassword;
      let held = false;
      const spy = jest.spyOn(passwords, 'verifyPassword').mockImplementation(async (given, stored) => {
        if (!held && given === password) {
          held = true;
          arrived.resolve();
          await released.promise;
        }
        return judge(given, stored);
      });
      return {
        arrived: arrived.promise,
        release: released.resolve,
        restore: () => {
          released.resolve();
          spy.mockRestore();
        },
      };
    };
    const tenWrongAt = async (email: string): Promise<number[]> => {
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) statuses.push((await login(email, `a-wrong-guess-${i}`)).status);
      return statuses;
    };

    it('forgets the count a right password stands under only as its account stands once it is judged: a vouched account confirming it is you while another account confirms its address leaves that account its pause, signing in opens nothing, and a confirmation or a sign-in whose password changed meanwhile leaves the new one its pause', async () => {
      for (const via of ['reverify', 'sign-in'] as const) {
        const account = await vouched(`settle-${via}`);
        const prover = await person(`settle-${via}-prover`);
        const held = holdJudging(account.password);
        try {
          const inFlight =
            via === 'reverify' ? reverify(account, account.password) : login(account.email, account.password);
          const answered = inFlight.then((res) => ({ status: res.status, code: res.body.code as unknown }));
          await reached(held.arrived, `the ${via}`);
          await changeTo(prover, account.email);
          expect(await tenWrongAt(account.email)).toEqual(Array(10).fill(401));
          expect((await login(account.email, prover.password)).body.code).toBe('invalid_credentials');
          held.release();
          expect(await answered).toEqual(
            via === 'reverify'
              ? { status: 200, code: undefined }
              : { status: 401, code: 'invalid_credentials' },
          );
        } finally {
          held.restore();
        }
        expect((await login(account.email, prover.password)).body.code).toBe('invalid_credentials');
      }

      for (const via of ['reverify', 'sign-in'] as const) {
        const owner = await person(`settle-changed-${via}`);
        const held = holdJudging(owner.password);
        try {
          const inFlight =
            via === 'reverify' ? reverify(owner, owner.password) : login(owner.email, owner.password);
          const answered = inFlight.then((res) => ({ status: res.status, code: res.body.code as unknown }));
          await reached(held.arrived, `the ${via}`);
          await passwordChanged(owner);
          expect(await tenWrongAt(owner.email)).toEqual(Array(10).fill(401));
          held.release();
          expect(await answered).toEqual(
            via === 'reverify'
              ? { status: 401, code: 'session_ended' }
              : { status: 401, code: 'invalid_credentials' },
          );
        } finally {
          held.restore();
        }
        expect((await login(owner.email, NEW_PASSWORD)).body.code).toBe('invalid_credentials');
      }
    }, 90_000);

    it('opens a password sign-in’s session under the admission lock it found the account still reached under, so a confirmation of the address waits for it, and the next sign-in reaches the account that confirmed it', async () => {
      const account = await vouched('settle-lock');
      const prover = await person('settle-lock-prover');
      const pending = await changeCode(prover.session, account.email);
      const opening = probes.holdQuery(/INSERT INTO auth_sessions/);
      try {
        const signedIn = login(account.email, account.password).then((res) => ({
          status: res.status,
          id: res.body.user?.id as unknown,
        }));
        await reached(opening.arrived, 'the sign-in opening its session');
        const confirmed = verifyChange(prover.session, pending.id, pending.code).then((res) => res.status);
        await waitingIn(db, /pg_advisory_xact_lock\(\$1, 0\)/);
        opening.release();
        expect(await signedIn).toEqual({ status: 200, id: account.id });
        expect(await confirmed).toBe(200);
      } finally {
        opening.restore();
      }
      expect((await login(account.email, account.password)).body.code).toBe('invalid_credentials');
      expect((await login(account.email, prover.password)).body.user?.id).toBe(prover.id);
    }, 30_000);

    it('opens nothing for a password sign-in whose account moved off the address it was typed at while it was judged, and leaves the account that confirmed that address next its pause', async () => {
      const ada = await person('settle-moved');
      const prover = await person('settle-moved-prover');
      const held = holdJudging(ada.password);
      try {
        const answered = login(ada.email, ada.password).then((res) => ({
          status: res.status,
          code: res.body.code as unknown,
        }));
        await reached(held.arrived, 'the sign-in');
        await changeTo(ada, unique('settle-moved-new'));
        await changeTo(prover, ada.email);
        expect(await tenWrongAt(ada.email)).toEqual(Array(10).fill(401));
        held.release();
        expect(await answered).toEqual({ status: 401, code: 'invalid_credentials' });
      } finally {
        held.restore();
      }
      expect((await login(ada.email, prover.password)).body.code).toBe('invalid_credentials');
    }, 30_000);

    it('reads whether a password sign-in still stands only once it holds the admission lock, so a confirmation of the address that commits while it waits for that lock leaves it refused and the account that confirmed the address its pause', async () => {
      const account = await vouched('settle-order');
      const prover = await person('settle-order-prover');
      const pending = await changeCode(prover.session, account.email);
      const confirming = probes.holdQuery(/pg_advisory_xact_lock\(\$1, 0\)/, 'after');
      try {
        const confirmed = verifyChange(prover.session, pending.id, pending.code).then((res) => res.status);
        await reached(confirming.arrived, 'the confirmation holding the admission lock');
        const signedIn = login(account.email, account.password).then((res) => ({
          status: res.status,
          code: res.body.code as unknown,
        }));
        await waitingIn(db, /pg_advisory_xact_lock_shared\(\$1, 0\)/);
        expect(await tenWrongAt(account.email)).toEqual(Array(10).fill(401));
        confirming.release();
        expect(await confirmed).toBe(200);
        expect(await signedIn).toEqual({ status: 401, code: 'invalid_credentials' });
      } finally {
        confirming.restore();
      }
      expect((await login(account.email, prover.password)).body.code).toBe('invalid_credentials');
    }, 30_000);

    it('moves the account to the address its code proves, ending its other codes, keeping every session, and telling the old address where it went', async () => {
      const ada = await person('change-ada');
      const other = await sessionFor(db, ada.id, SSO_SECRET_KEY);
      const reset = await call('post', '/api/auth/local/password-reset')
        .send({ email: ada.email })
        .expect(202);
      const resetCode = codeIn(await catcher.to(ada.email, RESET_CODE_SUBJECT));
      const abandoned = await changeCode(ada.session, unique('change-abandoned'));

      const typed = `Ada.New-${randomBytes(4).toString('hex')}@E2E.Local`;
      const held = typed.toLowerCase();
      const asked = await askChange(ada.session, typed).expect(202);
      expect(asked.headers['cache-control']).toBe('no-store');
      expect(asked.body).toEqual({
        challenge_id: expect.any(String),
        resend_after: 30,
        expires_in: 600,
        resends_left: 2,
      });
      const codeMail = await catcher.to(held, CODE_SUBJECT);
      expect(codeMail.text).toContain('Confirm your new email');
      expect(await userRow(ada.id)).toMatchObject({ email: ada.email, former_emails: null });

      const verified = await verifyChange(ada.session, asked.body.challenge_id as string, codeIn(codeMail));
      expect({
        status: verified.status,
        body: verified.body,
        cache: verified.headers['cache-control'],
      }).toEqual({
        status: 200,
        body: { email: held },
        cache: 'no-store',
      });
      expect(await spent(reset.body.challenge_id as string)).toBe(true);
      expect(await userRow(ada.id)).toMatchObject({
        email: held,
        email_verified: true,
        former_emails: [ada.email],
      });
      for (const session of [ada.session, other]) {
        expect((await me(session).expect(200)).body).toMatchObject({
          user: { id: ada.id, email: held },
          email_verified: true,
        });
      }
      await login(held, ada.password).expect(200);
      expect(refusal(await login(ada.email, ada.password))).toEqual({
        status: 401,
        code: 'invalid_credentials',
      });
      expect(await changeEvents(ada.id)).toEqual([{ payload: { source: 'change' } }]);

      const completed = await call('post', '/api/auth/local/password-reset/complete').send({
        challenge_id: reset.body.challenge_id as string,
        code: resetCode,
        new_password: NEW_PASSWORD,
      });
      expect(refusal(completed)).toEqual({ status: 400, code: 'code_expired' });
      expect(refusal(await verifyChange(ada.session, abandoned.id, abandoned.code))).toEqual({
        status: 400,
        code: 'code_expired',
      });

      const notice = await catcher.to(ada.email, CHANGED_SUBJECT);
      expect(notice.text).toContain(`now signs in with a***@e2e.local instead of this address`);
      expect(`${notice.text}${notice.html}`).not.toContain(held.split('@')[0]!);
      expect(catcher.messages.filter((m) => m.to.includes(held) && m.subject === CHANGED_SUBJECT)).toEqual(
        [],
      );
    });

    it('tells an old address the account never confirmed nothing and keeps it nowhere, as it may not be theirs, and tells a confirmed one where the account went', async () => {
      const ula = await person('unconfirmed-ula');
      await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [ula.id]);
      const confirmed = unique('unconfirmed-confirmed');
      const first = await changeCode(ula.session, confirmed);
      const later = unique('unconfirmed-later');
      const mailed = await mailDispatchedDuring(async () => {
        await verifyChange(ula.session, first.id, first.code).expect(200);
        await changeTo(ula, later);
      });

      expect(mailed.map(({ purpose, to }) => ({ purpose, to }))).toEqual([
        { purpose: 'email_change_code', to: later },
        { purpose: 'email_changed', to: confirmed },
      ]);
      expect(await userRow(ula.id)).toMatchObject({ email: later, former_emails: [confirmed] });
      expect((await catcher.to(confirmed, CHANGED_SUBJECT)).text).toContain(
        'now signs in with u***@e2e.local',
      );
      expect(
        catcher.messages.filter((m) => m.to.includes(ula.email) && m.subject === CHANGED_SUBJECT),
      ).toEqual([]);
    });

    it('sends a Clerk placeholder no notice that the account left it, and keeps its leaving', async () => {
      const placeholder = 'user_placeholderleaving001@users.clerk.local';
      const wes = await insertAccount(db, 'placeholder-wes', SSO_SECRET_KEY, { email: placeholder });
      const next = unique('placeholder-next');
      expect((await mailDispatchedDuring(() => changeTo(wes, next))).map(({ to }) => to)).toEqual([next]);
      expect(await userRow(wes.id)).toMatchObject({ email: next, former_emails: [placeholder] });
    });

    it('answers an address another account holds exactly as a free one, and refuses it only once its code is entered', async () => {
      const bo = await person('held-bo');
      const cy = await person('held-cy');
      const toHeld = await askChange(bo.session, cy.email.toUpperCase()).expect(202);
      const toFree = await askChange(bo.session, unique('held-free')).expect(202);
      expect(shapeOf(toHeld)).toEqual(shapeOf(toFree));

      const code = await codeTo(cy.email);
      const taken = await verifyChange(bo.session, toHeld.body.challenge_id as string, code);
      expect(refusal(taken)).toEqual({ status: 409, code: 'email_taken' });
      expect(await userRow(bo.id)).toMatchObject({ email: bo.email, former_emails: null });
      expect(await userRow(cy.id)).toMatchObject({ email: cy.email, email_verified: true });
      expect(await changeEvents(bo.id)).toEqual([]);
    });

    it('refuses an unchanged or undeliverable address, and one from a session not confirmed recently, sending nothing', async () => {
      const dee = await person('refuse-dee');
      expect(refusal(await askChange(dee.session, dee.email.toUpperCase()))).toEqual({
        status: 422,
        code: 'email_unchanged',
      });
      expect(refusal(await askChange(dee.session, 'not an address'))).toEqual({
        status: 400,
        code: 'email_invalid',
      });
      const later = unique('refuse-later');
      const stale = await sessionFor(db, dee.id, SSO_SECRET_KEY, { verifiedAgoMs: ELEVEN_MINUTES_MS });
      expect(refusal(await askChange(stale, later))).toEqual({ status: 403, code: 'reauth_required' });
      expect((await challengesTo(later)).rows).toEqual([]);

      const renewed = await call('post', '/api/auth/session/reverify', stale)
        .send({ password: dee.password })
        .expect(200);
      await changeTo({ ...dee, session: renewed.body.token as string }, later);
      expect((await userRow(dee.id)).email).toBe(later);
    });

    it("answers another account's challenge as an unknown one, spending none of its guesses", async () => {
      const eve = await person('cross-eve');
      const fin = await person('cross-fin');
      const target = unique('cross-target');
      const eves = await changeCode(eve.session, target);
      expect(refusal(await verifyChange(fin.session, eves.id, eves.code))).toEqual({
        status: 400,
        code: 'code_expired',
      });
      expect(refusal(await resendChange(fin.session, eves.id))).toEqual({
        status: 400,
        code: 'code_expired',
      });
      expect((await challengesTo(target)).rows).toEqual([{ id: eves.id, guesses: 0, consumed: false }]);
      expect((await userRow(fin.id)).email).toBe(fin.email);

      await verifyChange(eve.session, eves.id, eves.code).expect(200);
      expect((await userRow(eve.id)).email).toBe(target);
    });

    it('sends a change’s code again as a sign-up’s, the one before it dead, within its address’s budgets', async () => {
      const gil = await person('resend-gil');
      const target = unique('resend-target');
      const first = await changeCode(gil.session, target);
      const soon = await resendChange(gil.session, first.id);
      expect(refusal(soon)).toEqual({ status: 429, code: 'resend_too_soon' });
      await db.query(
        `UPDATE email_challenges SET sent_at = ARRAY(SELECT at - interval '31 seconds' FROM unnest(sent_at) AS u(at))
          WHERE id = $1`,
        [first.id],
      );
      const again = await resendChange(gil.session, first.id).expect(202);
      expect(again.body).toEqual({
        challenge_id: first.id,
        resend_after: 30,
        expires_in: 600,
        resends_left: 1,
      });
      const second = await codeTo(target);
      const dead = await verifyChange(gil.session, first.id, first.code === second ? '000000' : first.code);
      expect(dead.body).toMatchObject({ code: 'code_invalid', attempts_left: 4 });
      await verifyChange(gil.session, first.id, second).expect(200);

      const hal = await person('budget-hal');
      const network = clientAddress();
      const spent = unique('budget-target');
      for (let i = 0; i < 3; i++) await askChange(hal.session, spent, network).expect(202);
      const past = await askChange(hal.session, spent, network);
      expect(past.body).toMatchObject({ code: 'too_many_codes', retry_after_s: expect.any(Number) });
      expect(past.status).toBe(429);
    });

    it('refuses an account that signs in only through the identity provider, which sets its email, and lets one with a password beside it change', async () => {
      const ivy = await person('follows-ivy');
      await withoutPassword(db, ivy.id, { issuer: idp.issuer });
      const session = await sessionFor(db, ivy.id, SSO_SECRET_KEY, {
        via: { method: 'oidc', idp: idp.issuer },
      });
      expect(refusal(await askChange(session, unique('follows-new')))).toEqual({
        status: 409,
        code: 'email_follows_provider',
      });

      const jon = await person('follows-jon');
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, now())`,
        [jon.id, idp.issuer, `sub-${randomUUID()}`, jon.email],
      );
      const target = unique('follows-jon-new');
      await changeTo(jon, target);
      expect((await userRow(jon.id)).email).toBe(target);
    });

    it('records the address single sign-on moves an account away from, each once', async () => {
      const id = await followingAccount('sub-follow', 'follow.old@example.com');
      await signInAs('sub-follow', 'follow.new@example.com', id);
      expect(await userRow(id)).toMatchObject({
        email: 'follow.new@example.com',
        former_emails: ['follow.old@example.com'],
      });
      await signInAs('sub-follow', 'Follow.Old@example.com', id);
      await signInAs('sub-follow', 'follow.new@example.com', id);
      expect(await userRow(id)).toMatchObject({
        email: 'follow.new@example.com',
        former_emails: ['follow.old@example.com', 'follow.new@example.com'],
      });
      expect(await changeEvents(id)).toHaveLength(3);
    });

    it('makes exactly one owner of an address two accounts verify at once', async () => {
      const kim = await person('race-kim');
      const lee = await person('race-lee');
      const target = unique('race-target');
      const kims = await changeCode(kim.session, target);
      const lees = await changeCode(lee.session, target);
      const holder = new Client({ connectionString: databaseUrl });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
        const both = Promise.all([
          verifyChange(kim.session, kims.id, kims.code).then((res) => res),
          verifyChange(lee.session, lees.id, lees.code).then((res) => res),
        ]);
        await probes.lockWaiters(2);
        await holder.query('COMMIT');
        const answers = (await both).map(refusal).sort((a, b) => a.status - b.status);
        expect(answers).toEqual([
          { status: 200, code: undefined },
          { status: 409, code: 'email_taken' },
        ]);
      } finally {
        await holder.end();
      }
      const owners = await db.query(`SELECT id FROM users WHERE lower(email) = $1 AND email_verified`, [
        target,
      ]);
      expect(owners.rows).toHaveLength(1);
      expect([kim.id, lee.id]).toContain(owners.rows[0]!.id);
    });

    it('refuses a verify a deletion mark reached the account before, giving the tombstone nothing', async () => {
      const mo = await person('mark-first');
      const target = unique('mark-first-target');
      const pending = await changeCode(mo.session, target);
      const parked = probes.holdQuery(/pg_advisory_xact_lock\(\$1, 0\)/);
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        const verify = verifyChange(mo.session, pending.id, pending.code).then((res) => res);
        await reached(parked.arrived, 'the verify about to take the admission lock');
        await marker.query('BEGIN');
        expect((await markDeletion(sqlOverClient(marker), mo.id, false)).blockers).toEqual([]);
        parked.release();
        await probes.lockWaiters(1);
        await marker.query('COMMIT');
        expect(refusal(await verify)).toEqual({ status: 400, code: 'code_expired' });
      } finally {
        parked.restore();
        await marker.end();
      }
      expect(await userRow(mo.id)).toMatchObject({
        email: mo.email,
        email_verified: false,
        former_emails: null,
      });
      expect(await leavings(mo.id)).toEqual([]);
      expect(await changeEvents(mo.id)).toEqual([]);
    });

    it('lets a verify holding the account finish before a deletion mark waiting on it, which then keeps the old address beside the new', async () => {
      const ned = await person('verify-first');
      const target = unique('verify-first-target');
      const pending = await changeCode(ned.session, target);
      const before = await probes.deadlocks();
      const parked = probes.holdQuery(/FOR NO KEY UPDATE/, 'after');
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        const verify = verifyChange(ned.session, pending.id, pending.code).then((res) => res);
        await reached(parked.arrived, 'the verify holding its account');
        await marker.query('BEGIN');
        const mark = markDeletion(sqlOverClient(marker), ned.id, false);
        await probes.lockWaiters(1);
        parked.release();
        expect((await verify).status).toBe(200);
        expect((await mark).blockers).toEqual([]);
        await marker.query('COMMIT');
      } finally {
        parked.restore();
        await marker.end();
      }
      expect(await probes.deadlocksSince(before)).toBe(0);
      expect(await userRow(ned.id)).toMatchObject({
        email: target,
        email_verified: false,
        former_emails: [ned.email],
      });
      expect(await leavings(ned.id)).toEqual([ned.email]);
    });

    it('refuses a name edit a deletion mark reached the account before, leaving the tombstone its deleted name', async () => {
      const oli = await person('rename-marked');
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        await marker.query('BEGIN');
        expect((await markDeletion(sqlOverClient(marker), oli.id, false)).blockers).toEqual([]);
        const renamed = rename(oli.session, 'Too Late').then((res) => res);
        await probes.lockWaiters(1);
        await marker.query('COMMIT');
        expect(refusal(await renamed)).toEqual({ status: 401, code: 'account_deleted' });
      } finally {
        await marker.end();
      }
      expect((await userRow(oli.id)).name).toBe('Deleted user');
    });

    it('refuses an email change a deletion mark reached the account before, issuing and sending the tombstone nothing', async () => {
      const pia = await person('change-marked');
      const target = unique('change-marked-target');
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        const mailed = await mailDispatchedDuring(async () => {
          await marker.query('BEGIN');
          expect((await markDeletion(sqlOverClient(marker), pia.id, false)).blockers).toEqual([]);
          const asked = askChange(pia.session, target).then((res) => res);
          await probes.lockWaiters(1);
          await marker.query('COMMIT');
          expect(refusal(await asked)).toEqual({ status: 401, code: 'account_deleted' });
        });
        expect(mailed).toEqual([]);
      } finally {
        await marker.end();
      }
      expect((await challengesTo(target)).rows).toEqual([]);
      expect((await userRow(pia.id)).email).toBe(pia.email);
    });

    it('marks an account deleted keeping every address it moved away from, each once, and none its single sign-on was only linked at', async () => {
      const pat = await person('merge-pat');
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, 'Pat.Linked@Example.COM', now())`,
        [pat.id, idp.issuer, `sub-${randomUUID()}`],
      );
      const second = unique('merge-second');
      await changeTo(pat, second);
      await changeTo(pat, pat.email);
      await changeTo(pat, unique('merge-last'));
      expect((await userRow(pat.id)).former_emails).toEqual([pat.email, second]);

      await app.get(AccountDeletionService).mark(pat.id);
      expect((await userRow(pat.id)).former_emails).toEqual([pat.email, second]);
    });

    it('marks an account deleted taking every code and notice at the mailbox it holds, in either spelling, and deleting nothing at any other: at each address an email change or its single sign-on moved it from, and one only a provider it connected confirmed, its own codes are spent and a stranger’s left waiting', async () => {
      const ria = await person('codes-ria');
      const local = `codes-ria-${randomBytes(4).toString('hex')}`;
      const unicode = `${local}@bücher.example`;
      const ascii = `${local}@xn--bcher-kva.example`;
      const linked = unique('codes-ria-linked');
      const subject = `sub-${randomUUID()}`;
      const followed = unique('codes-otto-old');
      const following = unique('codes-otto-new');
      const bystander = unique('codes-bystander');
      await call('post', '/api/auth/local/password-reset').send({ email: ria.email }).expect(202);
      await strangerAt(ria.email);
      await changeTo(ria, unicode);
      await strangerAt(ascii);
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
         VALUES (gen_random_uuid(), $1, 'https://accounts.google.com', $2, $3, now())`,
        [ria.id, `sub-${randomUUID()}`, linked],
      );
      await strangerAt(linked);
      const otto = await followingAccount(subject, followed);
      await strangerAt(followed);
      await signInAs(subject, following, otto);
      await strangerAt(following);
      await strangerAt(bystander);

      const { email: current } = await userRow(ria.id);
      await call('post', '/api/account/deletion', ria.session).send({ confirm_email: current }).expect(202);
      await app.get(AccountDeletionService).mark(otto);
      const left = await db.query<{ email: string; user_id: string | null; waiting: boolean }>(
        `SELECT email, user_id, consumed_at IS NULL AS waiting FROM email_challenges WHERE mailbox = ANY($1::text[])`,
        [[ria.email, ascii, linked, followed, following, bystander]],
      );
      const sorted = <T extends { email: string; waiting: boolean }>(rows: T[]): T[] =>
        [...rows].sort((a, b) => `${a.email} ${a.waiting}`.localeCompare(`${b.email} ${b.waiting}`));
      expect(sorted(left.rows)).toEqual(
        sorted([
          { email: bystander, user_id: null, waiting: true },
          { email: followed, user_id: null, waiting: true },
          { email: linked, user_id: null, waiting: true },
          { email: ria.email, user_id: null, waiting: false },
          { email: ria.email, user_id: null, waiting: true },
        ]),
      );
    });

    it('keeps every code of another account, at each mailbox a deleted account held or any other: a reset waiting at its former address or elsewhere still works, and a change asked at its current address still counts its guesses', async () => {
      const ana = await person('kept-ana');
      const bea = await person('kept-bea');
      const cy = await person('kept-cy');
      const dee = await person('kept-dee');
      const current = unique('kept-ana-now');
      await changeTo(ana, current);
      await changeTo(bea, ana.email);
      const resetAt = async (email: string) => {
        const reset = await call('post', '/api/auth/local/password-reset').send({ email }).expect(202);
        const id = reset.body.challenge_id as string;
        const code = codeIn(await catcher.to(email, RESET_CODE_SUBJECT));
        const complete = (guess: string) =>
          call('post', '/api/auth/local/password-reset/complete').send({
            challenge_id: id,
            code: guess,
            new_password: NEW_PASSWORD,
          });
        return {
          id,
          complete: () => complete(code),
          miss: () => complete(code === '000000' ? '111111' : '000000'),
        };
      };
      const beas = await resetAt(ana.email);
      await beas.miss().expect(400);
      const dees = await resetAt(dee.email);
      const asked = await changeCode(cy.session, current);
      await verifyChange(cy.session, asked.id, asked.code === '000000' ? '111111' : '000000').expect(400);

      await call('post', '/api/account/deletion', ana.session).send({ confirm_email: current }).expect(202);
      const kept = await db.query(
        `SELECT id::text, user_id::text, cardinality(guessed_at) AS guesses, consumed_at IS NULL AS waiting
           FROM email_challenges WHERE id = ANY($1::uuid[]) ORDER BY created_at`,
        [[beas.id, dees.id, asked.id]],
      );
      expect(kept.rows).toEqual([
        { id: beas.id, user_id: bea.id, guesses: 1, waiting: true },
        { id: dees.id, user_id: dee.id, guesses: 0, waiting: true },
        { id: asked.id, user_id: cy.id, guesses: 1, waiting: true },
      ]);
      await beas.complete().expect(200);
      await login(ana.email, NEW_PASSWORD).expect(200);
      await dees.complete().expect(200);
      await login(dee.email, NEW_PASSWORD).expect(200);
    });

    it('keeps counting the guesses an account spent at an address it never held, even one a provider it connected named without confirming it, once it is deleted, so another account asking there is still refused, and leaves a stranger’s code there waiting', async () => {
      const eve = await person('spent-eve');
      const target = unique('spent-target');
      const linked = await throughIdp(
        `sub-${randomUUID()}`,
        { email: target, email_verified: false, name: 'Eve' },
        eve.session,
      );
      expect(linked.body).toEqual({ connected: true, email: target });
      const stranger = await call('post', '/api/auth/local/password-reset')
        .send({ email: target })
        .expect(202);
      for (const minutesAgo of [1, 2, 3]) {
        const network = clientAddress();
        const session = await sessionFor(db, eve.id, SSO_SECRET_KEY, { verifiedAgoMs: minutesAgo * 60_000 });
        for (let challenge = 0; challenge < 2; challenge++) {
          const asked = await askChange(session, target, network).expect(202);
          const code = await codeTo(target);
          for (let guess = 0; guess < 5; guess++) {
            await verifyChange(
              session,
              asked.body.challenge_id as string,
              code === '000000' ? '111111' : '000000',
            ).expect(400);
          }
        }
      }
      const next = await person('spent-next');
      const refused = async () =>
        expect(refusal(await askChange(next.session, target))).toEqual({
          status: 429,
          code: 'too_many_codes',
        });
      await refused();

      await call('post', '/api/account/deletion', eve.session).send({ confirm_email: eve.email }).expect(202);
      expect(await app.get(AccountDeletionService).finish(eve.id)).toBe(true);
      await refused();
      const kept = await db.query(
        `SELECT user_id, consumed_at IS NOT NULL AS spent, code_hash, cardinality(guessed_at) AS guesses
           FROM email_challenges WHERE email = $1 AND purpose = 'email_change'`,
        [target],
      );
      expect(kept.rows).toEqual(Array(6).fill({ user_id: null, spent: true, code_hash: null, guesses: 5 }));
      const strangers = await db.query(
        `SELECT id::text, user_id, consumed_at IS NULL AS waiting FROM email_challenges
          WHERE email = $1 AND purpose = 'password_reset'`,
        [target],
      );
      expect(strangers.rows).toEqual([{ id: stranger.body.challenge_id, user_id: null, waiting: true }]);
    });

    it('keeps no address an account moves away from unconfirmed, by an email change or single sign-on, and never counts one it did not confirm as held: deleting the account leaves a stranger’s code waiting at it, and at an unconfirmed current address', async () => {
      const unconfirmed = async (id: string, email: string) => {
        await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [id]);
        await strangerAt(email);
      };
      const una = await person('unheld-una');
      await unconfirmed(una.id, una.email);
      const unaNow = unique('unheld-una-now');
      await changeTo(una, unaNow);
      const subject = `sub-${randomUUID()}`;
      const left = unique('unheld-otto-old');
      const otto = await followingAccount(subject, left);
      await unconfirmed(otto, left);
      const ottoNow = unique('unheld-otto-now');
      await signInAs(subject, ottoNow, otto);
      const ivo = await person('unheld-ivo');
      await unconfirmed(ivo.id, ivo.email);
      expect([(await userRow(una.id)).former_emails, (await userRow(otto)).former_emails]).toEqual([
        null,
        null,
      ]);
      expect([await leavings(una.id), await leavings(otto)]).toEqual([[], []]);

      await call('post', '/api/account/deletion', una.session).send({ confirm_email: unaNow }).expect(202);
      await app.get(AccountDeletionService).mark(otto);
      await call('post', '/api/account/deletion', ivo.session).send({ confirm_email: ivo.email }).expect(202);
      const waiting = await db.query<{ email: string }>(
        `SELECT email FROM email_challenges WHERE email = ANY($1::text[]) AND user_id IS NULL AND consumed_at IS NULL`,
        [[una.email, left, ivo.email]],
      );
      expect(waiting.rows.map((row) => row.email).sort()).toEqual([left, una.email, ivo.email].sort());
    });

    it('scrubs every address the account had confirmed before an email change from the events and the log, exactly as its current one, and none it never confirmed', async () => {
      const witness = await person('scrub-witness');
      const sam = await person('scrub-sam');
      const una = await person('scrub-una');
      await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [una.id]);
      const current = unique('scrub-current');
      const unaNow = unique('scrub-una-now');
      const bystander = unique('scrub-bystander');
      const named = {
        former: sam.email,
        shouted: sam.email.toUpperCase(),
        current,
        unconfirmed: una.email,
        bystander,
      };

      const logged = await linesLoggedDuring(async () => {
        await changeTo(sam, current);
        await changeTo(una, unaNow);
        for (const [label, email] of Object.entries(named)) {
          for (const orgId of [witness.personalOrg, null]) {
            await db.query(
              `INSERT INTO domain_events (id, org_id, actor_user_id, actor_type, type, subject_type, subject_id, payload, created_at)
               VALUES (gen_random_uuid(), $1, $2::uuid, 'user', 'e2e.named', 'user', $2::text,
                       json_build_object('label', $3::text, 'email', $4::text), now())`,
              [orgId, witness.id, label, email],
            );
          }
        }
        await call('post', '/api/account/deletion', sam.session).send({ confirm_email: current }).expect(202);
        await call('post', '/api/account/deletion', una.session).send({ confirm_email: unaNow }).expect(202);
        await app.get(AccountDeletionService).finish(sam.id);
        await app.get(AccountDeletionService).finish(una.id);
      });

      const left = await db.query(
        `SELECT payload ->> 'label' AS label, CASE WHEN org_id IS NULL THEN 'none' ELSE 'witness' END AS org,
                payload ->> 'email' AS email
           FROM domain_events WHERE type = 'e2e.named' ORDER BY 1, 2`,
      );
      expect(left.rows).toEqual([
        { label: 'bystander', org: 'none', email: bystander },
        { label: 'bystander', org: 'witness', email: bystander },
        { label: 'current', org: 'witness', email: null },
        { label: 'former', org: 'witness', email: null },
        { label: 'shouted', org: 'witness', email: null },
        { label: 'unconfirmed', org: 'none', email: una.email },
        { label: 'unconfirmed', org: 'witness', email: una.email },
      ]);
      for (const id of [sam.id, una.id]) {
        expect(await userRow(id)).toMatchObject({ name: 'Deleted user', former_emails: null });
      }
      for (const address of [sam.email, current, una.email, unaNow]) {
        expect(logged.toLowerCase()).not.toContain(address);
      }
    });

    it('takes an address single sign-on moved the account away from while it was confirmed out of every record, an invite to it that expired included, as its current one', async () => {
      const witness = await person('moved-witness');
      const subject = `sub-${randomUUID()}`;
      const old = unique('moved-old');
      const now = unique('moved-now');
      const otto = await followingAccount(subject, old);
      const org = await call('post', '/api/orgs', witness.session)
        .send({ name: 'Invited the old address' })
        .expect(201);
      const invite = await call('post', `/api/orgs/${org.body.id as string}/invites`, witness.session)
        .send({ email: old, role: 'member' })
        .expect(201);
      await db.query(
        `UPDATE org_invites SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1`,
        [invite.body.id],
      );
      const moved = await throughIdp(subject, { email: now, email_verified: true, name: 'Follow' });
      expect(moved.body.user).toMatchObject({ id: otto, email: now });
      expect(await columnsHolding(db, old)).toEqual([
        'domain_events.payload',
        'held_addresses.email',
        'org_invites.email',
        'user_identities.email_at_link',
        'users.former_emails',
      ]);

      await call('post', '/api/account/deletion', moved.body.token as string)
        .send({ confirm_email: now })
        .expect(202);
      expect(await app.get(AccountDeletionService).finish(otto)).toBe(true);

      expect(await columnsHolding(db, old)).toEqual([]);
      expect(await columnsHolding(db, now)).toEqual([]);
    });

    it('takes an address an email change left out only of the records made while the account held it, and once another account confirms it, that account’s deletion takes the records made since the change', async () => {
      const { ana, bob, address, anas, between, bobs } = await handedOver('held-left');

      await deleted(ana);
      expect(await naming(address, [...anas, ...between, ...bobs])).toEqual([false, false, true, true, true]);
      expect(await columnsHolding(db, address)).not.toContain('held_addresses.email');

      await deleted(bob);
      expect(await naming(address, [...between, ...bobs])).toEqual([false, false, false]);
      expect(await columnsHolding(db, address)).toEqual([]);
    });

    it('leaves the records of a later holder whose deletion is begun but not finished, which its own finish then takes', async () => {
      const { ana, bob, address, anas, between, bobs } = await handedOver('held-marked');
      const deletion = app.get(AccountDeletionService);
      await deletion.mark(bob.id);
      await deleted(ana);
      expect(await naming(address, [...anas, ...between, ...bobs])).toEqual([false, false, true, true, true]);

      expect(await deletion.finish(bob.id)).toBe(true);
      expect(await naming(address, [...between, ...bobs])).toEqual([false, false, false]);
    });

    it('keeps that a later holder confirmed an address once its deletion finishes, so the earlier holder’s deletion finished after it leaves a record made since for whoever confirms the address next', async () => {
      const deletion = app.get(AccountDeletionService);
      const sentAfterBob = async (
        label: string,
        order: (h: Handover, sent: () => Promise<void>) => Promise<void>,
      ) => {
        const h = await handedOver(label);
        let sent = { org: '', token: '' };
        await order(h, async () => {
          sent = await invited(h.witness, h.address);
        });
        expect([
          ...(await naming(h.address, [...h.anas, ...h.between, ...h.bobs])),
          ...(await eventsNaming(h.address, [sent.org])),
        ]).toEqual([false, false, false, false, false, true]);
        const nora = await person(`${label}-nora`);
        await changeTo(nora, h.address);
        await call('post', `/api/orgs/invites/${sent.token}/accept`, nora.session).expect(200);
        expect(await eventsNaming(h.address, [sent.org])).toEqual([true]);
        await deleted(nora);
        expect(await naming(h.address, [sent.org])).toEqual([false]);
      };
      await sentAfterBob('succeeded-live', async ({ ana, bob }, send) => {
        await deleted(bob);
        await send();
        await deleted(ana);
      });
      await sentAfterBob('succeeded-left', async ({ ana, bob }, send) => {
        await changeTo(bob, unique('succeeded-left-bob-now'));
        await deleted(bob);
        await send();
        await deleted(ana);
      });
      await sentAfterBob('succeeded-marked', async ({ ana, bob }, send) => {
        await deletion.mark(bob.id);
        await send();
        await deletion.mark(ana.id);
        expect(await deletion.finish(bob.id)).toBe(true);
        expect(await deletion.finish(ana.id)).toBe(true);
      });
    });

    it('keeps that a later holder confirmed an address it left here once its deletion, which an earlier version marked, finishes, so the earlier holder’s deletion finished after it leaves that holding’s records and one made since for whoever confirms the address next', async () => {
      const { witness, ana, bob, address, anas, between, bobs } = await handedOver('succeeded-legacy');
      await changeTo(bob, unique('succeeded-legacy-bob-now'));
      const deletion = app.get(AccountDeletionService);
      await deletion.mark(bob.id);
      await db.query(`UPDATE users SET email_held_at_mark = NULL, former_emails = '{}' WHERE id = $1`, [
        bob.id,
      ]);
      expect(await deletion.finish(bob.id)).toBe(true);
      expect(await naming(address, [...anas, ...between, ...bobs])).toEqual([true, true, true, true, true]);
      const sent = await invited(witness, address);

      await deleted(ana);
      expect([
        ...(await naming(address, [...anas, ...between, ...bobs])),
        ...(await eventsNaming(address, [sent.org])),
      ]).toEqual([false, false, true, true, true, true]);
      const nora = await person('succeeded-legacy-nora');
      await changeTo(nora, address);
      await call('post', `/api/orgs/invites/${sent.token}/accept`, nora.session).expect(200);
      expect(await eventsNaming(address, [sent.org])).toEqual([true]);
      await deleted(nora);
      expect(await naming(address, [sent.org])).toEqual([false]);
    });

    it('finishes a deletion an earlier version marked by taking its address out of every record made before the account that confirmed it since was made, and out of none of that account’s', async () => {
      const witness = await person('legacy-next-witness');
      const tee = await person('legacy-next-tee');
      const address = tee.email;
      const tees = await revokedIn(witness, address);
      const deletion = app.get(AccountDeletionService);
      await deletion.mark(tee.id);
      await db.query(`UPDATE users SET email_held_at_mark = NULL WHERE id = $1`, [tee.id]);
      const nora = await person('legacy-next-nora');
      await changeTo(nora, address);
      const noras = await revokedIn(witness, address);
      await changeTo(nora, unique('legacy-next-nora-now'));
      expect(await leavings(nora.id)).toEqual([nora.email, address]);
      const { rows } = await db.query<{ after: boolean }>(
        `SELECT n.created_at > t.deleted_at AS after FROM users n, users t WHERE n.id = $1 AND t.id = $2`,
        [nora.id, tee.id],
      );
      expect(rows).toEqual([{ after: true }]);

      expect(await deletion.finish(tee.id)).toBe(true);
      expect(await naming(address, [tees, noras])).toEqual([false, true]);
    });

    /** Nora confirms `address`, a record names it, and she changes away; then Pat confirms it, a record names it, Pat changes away too when `patLeaves`, and Pat's deletion is begun: the workspaces recording it in each one's time. */
    const laterHolders = async (
      label: string,
      witness: Account,
      address: string,
      { patLeaves = false } = {},
    ) => {
      const nora = await person(`${label}-nora`);
      await changeTo(nora, address);
      const noras = await revokedIn(witness, address);
      await changeTo(nora, unique(`${label}-nora-now`));
      const pat = await person(`${label}-pat`);
      await changeTo(pat, address);
      const pats = await revokedIn(witness, address);
      if (patLeaves) await changeTo(pat, unique(`${label}-pat-now`));
      await app.get(AccountDeletionService).mark(pat.id);
      return { pat, noras, pats };
    };

    it('finishes a deletion an earlier version marked before the deletion of a later holder of its address, taking that address out of its own records and out of none of a live holder’s', async () => {
      const witness = await person('legacy-first-witness');
      const tee = await person('legacy-first-tee');
      const address = tee.email;
      const tees = await revokedIn(witness, address);
      const deletion = app.get(AccountDeletionService);
      await deletion.mark(tee.id);
      await db.query(`UPDATE users SET email_held_at_mark = NULL WHERE id = $1`, [tee.id]);
      const { pat, noras, pats } = await laterHolders('legacy-first', witness, address);

      expect(await deletion.finish(tee.id)).toBe(true);
      expect(await naming(address, [tees, noras, pats])).toEqual([false, true, true]);
      expect(await deletion.finish(pat.id)).toBe(true);
      expect(await naming(address, [tees, noras, pats])).toEqual([false, true, false]);
    });

    it('finishes a deletion an earlier version marked before the deletion of a later holder that had left its address, taking that address out of its own records and out of none of a live holder’s', async () => {
      const witness = await person('legacy-left-witness');
      const tee = await person('legacy-left-tee');
      const address = tee.email;
      const tees = await revokedIn(witness, address);
      const deletion = app.get(AccountDeletionService);
      await deletion.mark(tee.id);
      await db.query(`UPDATE users SET email_held_at_mark = NULL WHERE id = $1`, [tee.id]);
      const { pat, noras, pats } = await laterHolders('legacy-left', witness, address, { patLeaves: true });
      expect(await leavings(pat.id)).toEqual([pat.email, address]);
      expect(
        (await db.query(`SELECT lower(email) = $2 AS holds FROM users WHERE id = $1`, [pat.id, address]))
          .rows,
      ).toEqual([{ holds: false }]);

      expect(await deletion.finish(tee.id)).toBe(true);
      expect(await naming(address, [tees, noras, pats])).toEqual([false, true, true]);
      expect(await deletion.finish(pat.id)).toBe(true);
      expect(await naming(address, [tees, noras, pats])).toEqual([false, true, false]);
    });

    it('takes an address the account left before leavings were kept, known by an invite it accepted, out of its own records when its deletion finishes before a later holder’s, and out of none of a live holder’s', async () => {
      const witness = await person('unkept-first-witness');
      const ana = await person('unkept-first-ana');
      const address = ana.email;
      const sent = await invited(witness, address);
      await call('post', `/api/orgs/invites/${sent.token}/accept`, ana.session).expect(200);
      const anas = await revokedIn(witness, address);
      await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [ana.id, unique('unkept-first-ana-now')]);
      const deletion = app.get(AccountDeletionService);
      const { pat, noras, pats } = await laterHolders('unkept-first', witness, address);
      await deletion.mark(ana.id);

      expect(await deletion.finish(ana.id)).toBe(true);
      expect(await naming(address, [anas, sent.org, noras, pats])).toEqual([false, false, true, true]);
      expect(await deletion.finish(pat.id)).toBe(true);
      expect(await naming(address, [anas, sent.org, noras, pats])).toEqual([false, false, true, false]);
    });

    it('takes the address an account holds out of none of the records made while an earlier account held it', async () => {
      const { ana, bob, address, anas, between, bobs } = await handedOver('held-now');

      await deleted(bob);
      expect(await naming(address, [...anas, ...between, ...bobs])).toEqual([
        true,
        true,
        false,
        false,
        false,
      ]);

      await deleted(ana);
      expect(await naming(address, anas)).toEqual([false, false]);
    });

    it('takes an address single sign-on moved the account from out only of the records made before another account confirmed it', async () => {
      const witness = await person('held-moved-witness');
      const bob = await person('held-moved-bob');
      const subject = `sub-${randomUUID()}`;
      const old = unique('held-moved-old');
      const otto = await followingAccount(subject, old);
      const ottos = [await expiredIn(witness, old), await revokedIn(witness, old)];
      const moved = await throughIdp(subject, {
        email: unique('held-moved-now'),
        email_verified: true,
        name: 'Follow',
      });
      await changeTo(bob, old);
      const bobs = [await revokedIn(witness, old), await expiredIn(witness, old)];

      await deleted({ id: otto, session: moved.body.token as string });
      expect(await naming(old, [...ottos, ...bobs])).toEqual([false, false, true, true]);
    });

    it('gives an invite one account accepted, and its events, to that account alone: deleting the account that held the address when it was sent leaves them, and deleting the one that accepted it takes them and none of the first account’s other records', async () => {
      const acceptedAcross = async (label: string) => {
        const witness = await person(`${label}-witness`);
        const carol = await person(`${label}-carol`);
        const acceptor = await person(`${label}-acceptor`);
        const address = carol.email;
        const sent = await invited(witness, address);
        const carols = await revokedIn(witness, address);
        await changeTo(carol, unique(`${label}-carol-now`));
        await changeTo(acceptor, address);
        await call('post', `/api/orgs/invites/${sent.token}/accept`, acceptor.session).expect(200);
        return { carol, acceptor, address, accepted: sent.org, carols };
      };

      const first = await acceptedAcross('accepted-first');
      await deleted(first.carol);
      expect(await eventsNaming(first.address, [first.accepted, first.carols])).toEqual([true, false]);
      expect(await naming(first.address, [first.accepted])).toEqual([true]);

      const second = await acceptedAcross('accepted-second');
      await deleted(second.acceptor);
      expect(await naming(second.address, [second.accepted, second.carols])).toEqual([false, true]);
    });

    it('gives an invite another account accepted to that account once its workspace is deleted too: deleting the account that held the address when it was sent leaves the invite’s events, and deleting the one that accepted it takes them', async () => {
      const witness = await person('accepted-gone-witness');
      const carol = await person('accepted-gone-carol');
      const acceptor = await person('accepted-gone-acceptor');
      const address = carol.email;
      const sent = await invited(witness, address);
      const carols = await revokedIn(witness, address);
      await changeTo(carol, unique('accepted-gone-carol-now'));
      await changeTo(acceptor, address);
      await call('post', `/api/orgs/invites/${sent.token}/accept`, acceptor.session).expect(200);
      await call('delete', `/api/orgs/${sent.org}`, witness.session).expect(200);
      const orphaned = async (): Promise<Array<string | null>> =>
        (
          await db.query<{ email: string | null }>(
            `SELECT payload ->> 'email' AS email FROM domain_events
              WHERE org_id IS NULL AND type = 'org.member_invited' AND subject_id = $1`,
            [sent.invite],
          )
        ).rows.map((row) => row.email);
      expect(await orphaned()).toEqual([address]);

      await deleted(carol);
      expect(await eventsNaming(address, [carols])).toEqual([false]);
      expect(await orphaned()).toEqual([address]);

      await deleted(acceptor);
      expect(await orphaned()).toEqual([]);
    });

    it('dates an email change’s leaving when the change takes the admission lock, by the clock records are made by, so a record made while the change waited for it is the leaving account’s and never the next holder’s', async () => {
      const witness = await person('held-clock-witness');
      const ana = await person('held-clock-ana');
      const bob = await person('held-clock-bob');
      const address = ana.email;
      const pending = await changeCode(ana.session, unique('held-clock-ana-now'));
      const parked = probes.holdQuery(/pg_advisory_xact_lock\(\$1, 0\)/);
      let waited = '';
      try {
        const verify = verifyChange(ana.session, pending.id, pending.code).then((res) => res);
        await reached(parked.arrived, 'the verify about to take the admission lock');
        waited = await revokedIn(witness, address);
        parked.release();
        expect((await verify).status).toBe(200);
      } finally {
        parked.restore();
      }
      await changeTo(bob, address);

      await deleted(bob);
      expect(await eventsNaming(address, [waited])).toEqual([true]);
      await deleted(ana);
      expect(await eventsNaming(address, [waited])).toEqual([false]);
    });

    it('dates a deletion’s mark when the mark takes the admission lock, by the clock records are made by, so an address the account took while the mark waited for it leaves none of the previous holder’s records', async () => {
      const witness = await person('mark-clock-witness');
      const eve = await person('mark-clock-eve');
      const dee = await person('mark-clock-dee');
      const address = eve.email;
      const eves = await revokedIn(witness, address);
      const leaving = await changeCode(eve.session, unique('mark-clock-eve-now'));
      const taking = await changeCode(dee.session, address);
      const before = await probes.deadlocks();
      const parked = probes.holdQuery(/FOR NO KEY UPDATE/, 'after');
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        const left = verifyChange(eve.session, leaving.id, leaving.code).then((res) => res);
        await reached(parked.arrived, 'the leaving verify holding the admission lock');
        const taken = verifyChange(dee.session, taking.id, taking.code).then((res) => res);
        await probes.lockWaiters(1);
        await marker.query('BEGIN');
        const mark = markDeletion(sqlOverClient(marker), dee.id, false);
        await probes.lockWaiters(2);
        parked.release();
        expect((await left).status).toBe(200);
        expect((await taken).status).toBe(200);
        expect((await mark).blockers).toEqual([]);
        // Read before it commits: from then on the service's own sweep may finish the deletion.
        const marked = await marker.query(`SELECT email, email_held_at_mark FROM users WHERE id = $1`, [
          dee.id,
        ]);
        expect(marked.rows).toEqual([{ email: address, email_held_at_mark: true }]);
        await marker.query('COMMIT');
      } finally {
        parked.restore();
        await marker.end();
      }
      expect(await probes.deadlocksSince(before)).toBe(0);
      expect(await leavings(eve.id)).toEqual([address]);

      expect(await app.get(AccountDeletionService).finish(dee.id)).toBe(true);
      expect(await eventsNaming(address, [eves])).toEqual([true]);
      await deleted(eve);
      expect(await eventsNaming(address, [eves])).toEqual([false]);
    });
  });

  describe('on an instance that sends no mail', () => {
    beforeAll(async () => {
      await freshInstance({ LOCAL_AUTH_ENABLED: 'true' });
    }, 30_000);

    it('keeps the address, saying a change needs mail, and still edits the name', async () => {
      const una = await person('no-mail-una');
      for (const res of [
        await askChange(una.session, unique('no-mail-new')),
        await resendChange(una.session, randomUUID()),
        await verifyChange(una.session, randomUUID(), '123456'),
      ]) {
        expect(refusal(res)).toEqual({ status: 404, code: 'email_change_unavailable' });
      }
      expect((await rename(una.session, 'Una Renamed').expect(200)).body).toEqual({ name: 'Una Renamed' });
      expect(await userRow(una.id)).toMatchObject({ email: una.email, name: 'Una Renamed' });
    });
  });

  describe('on an instance open to sign-up', () => {
    const pwned = new PwnedRangeFake();

    beforeAll(async () => {
      await pwned.start();
    });

    afterAll(async () => {
      await pwned.stop();
    });

    const register = (email: string, from?: string) =>
      call('post', '/api/auth/local/register', undefined, from).send({
        email,
        password: 'a-long-enough-passphrase',
      });

    it('holds a new address to the rules a password sign-up here would, with the same answers, and to one account per mailbox, its own aside', async () => {
      await freshInstance({ ...mailEnv(), OPEN_SIGNUP: 'true', PWNED_PASSWORDS_URL: pwned.url });
      const vic = await person('open-vic');
      const throwaway = `vic-${randomBytes(4).toString('hex')}@mailinator.com`;
      const asked = refusal(await askChange(vic.session, throwaway));
      expect(asked).toEqual({ status: 422, code: 'email_not_allowed' });
      expect(refusal(await register(throwaway))).toEqual(asked);

      const gmail = `wen.${randomBytes(4).toString('hex')}@gmail.com`;
      const wen = await person('open-wen');
      await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [wen.id, gmail]);
      const variant = `${gmail.replace('.', '').split('@')[0]}+sarati@gmail.com`;
      const pending = await changeCode(vic.session, variant);
      expect(refusal(await verifyChange(vic.session, pending.id, pending.code))).toEqual({
        status: 409,
        code: 'email_taken',
      });
      expect((await userRow(vic.id)).email).toBe(vic.email);

      const ownMailbox = `${gmail.replace('.', '').split('@')[0]}@gmail.com`;
      await changeTo(wen, ownMailbox);
      expect(await userRow(wen.id)).toMatchObject({ email: ownMailbox, former_emails: [gmail] });
    }, 30_000);

    it('once OPEN_SIGNUP is on, treats a vouch from before as overridden by a confirmed account at its mailbox under another spelling, as Confirm refuses it: an email change from it tells the old address nothing and keeps no leaving', async () => {
      await freshInstance({ ...mailEnv(), OPEN_SIGNUP: 'true', PWNED_PASSWORDS_URL: pwned.url });
      const local = `kim.${randomBytes(4).toString('hex')}`;
      const kim = await insertAccount(db, 'open-kim', SSO_SECRET_KEY, {
        vouched: true,
        email: `${local}@gmail.com`,
      });
      await insertAccount(db, 'open-kim-prover', SSO_SECRET_KEY, {
        email: `${local.replace('.', '')}@gmail.com`,
      });
      const confirm = await changeCode(kim.session, kim.email);
      expect(refusal(await verifyChange(kim.session, confirm.id, confirm.code))).toEqual({
        status: 409,
        code: 'email_taken',
      });

      const kimNow = unique('open-kim-now');
      const mailed = await mailDispatchedDuring(() => changeTo(kim, kimNow));
      expect(mailed.map(({ purpose, to }) => ({ purpose, to }))).toEqual([
        { purpose: 'email_change_code', to: kimNow },
      ]);
      expect(await userRow(kim.id)).toMatchObject({ email: kimNow, former_emails: null });
      expect((await db.query(`SELECT 1 FROM held_addresses WHERE user_id = $1`, [kim.id])).rows).toEqual([]);
    }, 30_000);

    it('holds a new address to the domains sign-up is narrowed to, with the same answer', async () => {
      await freshInstance({
        ...mailEnv(),
        OPEN_SIGNUP: 'true',
        SIGNUP_ALLOWED_DOMAINS: 'e2e.local',
        PWNED_PASSWORDS_URL: pwned.url,
      });
      const xia = await person('narrow-xia');
      const elsewhere = `xia-${randomBytes(4).toString('hex')}@elsewhere.example`;
      const asked = refusal(await askChange(xia.session, elsewhere));
      expect(asked).toEqual({ status: 403, code: 'email_domain_not_allowed' });
      expect(refusal(await register(elsewhere))).toEqual(asked);
      await changeTo(xia, unique('narrow-xia-new'));
    }, 30_000);

    it('leaves a stranger’s sign-up at an address an account moved away from working once that account is deleted, its sends still counted', async () => {
      await freshInstance({ ...mailEnv(), OPEN_SIGNUP: 'true', PWNED_PASSWORDS_URL: pwned.url });
      await person('left-witness');
      const wes = await person('left-wes');
      const wesNow = unique('left-wes-now');
      await changeTo(wes, wesNow);
      const network = clientAddress();
      const signUps: Array<{ id: string; code: string }> = [];
      for (let send = 0; send < 3; send++) {
        const res = await register(wes.email, network).expect(202);
        signUps.push({ id: res.body.challenge_id as string, code: await codeTo(wes.email) });
      }
      const refused = async () =>
        expect(refusal(await register(wes.email, network))).toEqual({ status: 429, code: 'too_many_codes' });
      await refused();

      await call('post', '/api/account/deletion', wes.session).send({ confirm_email: wesNow }).expect(202);
      await refused();
      const last = signUps.at(-1)!;
      const opened = await call('post', '/api/auth/local/register/verify').send({
        challenge_id: last.id,
        code: last.code,
      });
      expect({ status: opened.status, email: opened.body.user?.email as unknown }).toEqual({
        status: 201,
        email: wes.email,
      });
    }, 30_000);
  });
});

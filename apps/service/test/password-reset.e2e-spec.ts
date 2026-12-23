import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { markDeletion } from '../src/accounts/account-deletion.sql';
import { AppModule } from '../src/app.module';
import * as passwords from '../src/auth/local/password';
import { sweepSignInFailures } from '../src/auth/local/sign-in-failures';
import { configureApp } from '../src/bootstrap';
import { sqlOverClient } from '../src/database/sql-port';
import { insertAccount, sessionFor, type Account } from './support/accounts';
import { listenOnLoopback } from './support/listen';
import { lockProbes, pause, reached } from './support/lock-probes';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import {
  breachedPassword,
  PASSWORD_CHANGED_SUBJECT,
  RESET_CODE_SUBJECT,
  SIGN_IN_PAUSED_SUBJECT,
  USE_PROVIDER_SUBJECT,
  withoutPassword,
} from './support/passwords';
import { THIS_SERVICE } from './support/service-process';
import { codeIn } from './support/sign-up';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-password-resets';
const FRONTEND_URL = 'http://127.0.0.1:3999';
const ISSUER = 'https://idp.e2e.local';
const ELSEWHERE = 'https://former-idp.e2e.local';
const NEW_PASSWORD = 'a-new-passphrase-nobody-guessed';
const BOOT_VARS = [
  'SMTP_HOST',
  'SMTP_PORT',
  'EMAIL_FROM',
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'TRUST_PROXY_HOPS',
];

async function bootApp(databaseUrl: string, env: Record<string, string>): Promise<INestApplication> {
  for (const name of BOOT_VARS) delete process.env[name];
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl,
    PGBOSS_ENABLED: 'false',
    DBOS_ENABLED: 'false',
    MOCK_AUTH: 'false',
    LOCAL_AUTH_ENABLED: 'true',
    SECRET_KEY,
    FRONTEND_URL,
    DRIFT_POLL_INTERVAL_SECONDS: '0',
    ...env,
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ThrottlerStorage)
    .useValue({
      increment: () =>
        Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
    })
    .compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
  configureApp(app);
  await app.init();
  jest.spyOn(app.get(AccountDeletionService), 'sweep').mockResolvedValue();
  await listenOnLoopback(app);
  return app;
}

/** The answer as the caller sees it, the challenge id aside. */
const shapeOf = (res: request.Response) => ({
  status: res.status,
  type: res.headers['content-type'] as unknown,
  cache: res.headers['cache-control'] as unknown,
  length: res.headers['content-length'] as unknown,
  body: res.text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>'),
});

/** A forgotten password is reset by a code emailed to the account's address, for every kind of account that may take one; a breached password signs nothing in, and wrong passwords pause an address (constitution rows 20, 30 and 31). */
describe('password reset, breached passwords and the sign-in pause (e2e, isolated DB)', () => {
  let databaseUrl = '';
  let db: Client;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
  });

  afterAll(async () => {
    await db.end();
    for (const name of BOOT_VARS) delete process.env[name];
    process.env.DATABASE_URL = ADMIN_URL;
  });

  const person = (label: string): Promise<Account> => insertAccount(db, label, SECRET_KEY);
  const unique = (label: string): string => `${label}-${randomBytes(4).toString('hex')}@e2e.local`;
  const liveSessions = async (userId: string): Promise<string[]> =>
    (
      await db.query<{ id: string }>(
        `SELECT id FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at`,
        [userId],
      )
    ).rows.map((r) => r.id);
  const resetChallenges = (email: string) =>
    db.query<{ id: string; user_id: string | null; coded: boolean; attempts: number; consumed: boolean }>(
      `SELECT id, user_id, code_hash IS NOT NULL AS coded, attempts, consumed_at IS NOT NULL AS consumed
         FROM email_challenges WHERE email = $1 AND purpose = 'password_reset' ORDER BY created_at`,
      [email],
    );
  const runCli = (
    script: string,
    args: string[],
    input: string,
    env: Record<string, string> = { SECRET_KEY },
  ): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', `src/scripts/${script}`, ...args],
        { cwd: THIS_SERVICE, env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl, ...env } },
        (error, stdout, stderr) =>
          resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
      );
      child.stdin?.end(input);
    });

  describe('on an instance that sends mail, with single sign-on at its identity provider', () => {
    let app: INestApplication;
    let catcher: MailCatcher;
    const http = () => request(app.getHttpServer());
    const { lockWaiters, holdQuery, deadlocks, deadlocksSince } = lockProbes(
      () => app,
      () => db,
    );

    const requestReset = (email: string, from?: string) => {
      const req = http().post('/api/auth/local/password-reset');
      return (from ? req.set('X-Forwarded-For', from) : req).send({ email });
    };
    const resendReset = (challengeId: string) =>
      http().post('/api/auth/local/password-reset/resend').send({ challenge_id: challengeId });
    const completeReset = (challengeId: string, code: string, password = NEW_PASSWORD) =>
      http()
        .post('/api/auth/local/password-reset/complete')
        .send({ challenge_id: challengeId, code, new_password: password });
    const login = (email: string, password: string, from?: string) => {
      const req = http().post('/api/auth/local/login');
      return (from ? req.set('X-Forwarded-For', from) : req).send({ email, password });
    };
    const me = (token: string) => http().get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    const codeTo = async (email: string): Promise<string> =>
      codeIn(await catcher.to(email, RESET_CODE_SUBJECT));
    const wrong = (code: string): string => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    /** Starts a reset for `email` and reads the code it emailed: the challenge and the code. */
    const resetCode = async (email: string): Promise<{ id: string; code: string }> => {
      const res = await requestReset(email).expect(202);
      return { id: res.body.challenge_id as string, code: await codeTo(email) };
    };
    const mailTo = (email: string) => catcher.messages.filter((m) => m.to.includes(email));

    beforeAll(async () => {
      catcher = await startMailCatcher();
      app = await bootApp(databaseUrl, {
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(catcher.port),
        EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
        OIDC_ISSUER: ISSUER,
        OIDC_CLIENT_ID: 'sarati-e2e',
        OIDC_CLIENT_SECRET: 'an-e2e-client-secret',
        TRUST_PROXY_HOPS: '1',
      });
    }, 30_000);

    afterAll(async () => {
      await app.close();
      await catcher.close();
    });

    it('tells the client a forgotten password can be reset', async () => {
      const res = await http().get('/api/auth/local/status').expect(200);
      expect(res.body).toMatchObject({ enabled: true, email_delivery: true, password_reset: true });
    });

    it('answers every address alike, mailing a code to each account that may take a password, a note to one that signs in through the identity provider, and nothing to anyone else', async () => {
      const withPassword = await person('reset-any-password');
      const clerkMade = await person('reset-any-clerk');
      await withoutPassword(db, clerkMade.id, { clerk: true });
      const ssoElsewhere = await person('reset-any-elsewhere');
      await withoutPassword(db, ssoElsewhere.id, { issuer: ELSEWHERE });
      const followsProvider = await person('reset-any-provider');
      await withoutPassword(db, followsProvider.id, { issuer: ISSUER });
      const unconfirmed = await person('reset-any-unconfirmed');
      await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [unconfirmed.id]);
      const unknown = unique('reset-any-unknown');

      const answers = [];
      for (const email of [
        withPassword.email,
        clerkMade.email,
        ssoElsewhere.email,
        followsProvider.email,
        unconfirmed.email,
        unknown,
      ]) {
        answers.push(shapeOf(await requestReset(email.toUpperCase())));
      }
      expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
      expect(answers[0]?.status).toBe(202);
      expect(answers[0]?.cache).toBe('no-store');
      expect(JSON.parse(answers[0]!.body)).toEqual({
        challenge_id: '<id>',
        resend_after: 30,
        expires_in: 600,
        resends_left: 2,
      });

      for (const coded of [withPassword, clerkMade, ssoElsewhere]) {
        await expect(codeTo(coded.email)).resolves.toMatch(/^\d{6}$/);
        expect((await resetChallenges(coded.email)).rows).toEqual([
          expect.objectContaining({ user_id: coded.id, coded: true }),
        ]);
      }
      const note = await catcher.to(followsProvider.email, USE_PROVIDER_SUBJECT);
      expect(note.text).toContain('has no password here, so there is nothing to reset');
      expect(note.text).not.toMatch(/^\d{6}\r?$/m);
      expect((await resetChallenges(followsProvider.email)).rows).toEqual([
        expect.objectContaining({ user_id: followsProvider.id, coded: false }),
      ]);
      for (const nobody of [unconfirmed.email, unknown]) {
        expect((await resetChallenges(nobody)).rows).toEqual([
          expect.objectContaining({ user_id: null, coded: false }),
        ]);
      }
      await pause(500);
      expect([mailTo(unconfirmed.email), mailTo(unknown)]).toEqual([[], []]);
    }, 30_000);

    it('emails nothing to an address only a vouched account holds, exactly as to one no account holds', async () => {
      const vouched = await insertAccount(db, 'reset-vouched', SECRET_KEY, { vouched: true });
      const unknown = unique('reset-vouched-unknown');
      const answers = [shapeOf(await requestReset(vouched.email)), shapeOf(await requestReset(unknown))];
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]?.status).toBe(202);
      for (const nobody of [vouched.email, unknown]) {
        expect((await resetChallenges(nobody)).rows).toEqual([
          expect.objectContaining({ user_id: null, coded: false }),
        ]);
      }
      await pause(500);
      expect([mailTo(vouched.email), mailTo(unknown)]).toEqual([[], []]);
    });

    it('finds an account under any spelling of its domain as a sign-in does, counts its codes against its mailbox, and mails them to the address it holds, in ASCII', async () => {
      const idn = await person('reset-idn');
      const cherokee = await person('reset-cherokee');
      const localOf = (account: Account) => account.email.split('@')[0]!;
      const unicode = `${localOf(idn)}@bücher.example`;
      const ascii = `${localOf(cherokee)}@xn--f9dt7l.test`;
      await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [idn.id, unicode]);
      await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [cherokee.id, ascii]);

      for (const { account, held, typed, mailbox, envelope } of [
        {
          account: idn,
          held: unicode,
          typed: `${localOf(idn).toUpperCase()}@XN--BCHER-KVA.example`,
          mailbox: `${localOf(idn)}@xn--bcher-kva.example`,
          envelope: unicode,
        },
        {
          account: cherokee,
          held: ascii,
          typed: `${localOf(cherokee)}@ꮳꮃꭹ.test`,
          mailbox: ascii,
          envelope: `${localOf(cherokee)}@ᏣᎳᎩ.test`,
        },
      ]) {
        const res = await requestReset(typed).expect(202);
        const id = res.body.challenge_id as string;
        expect(
          (await db.query(`SELECT email, mailbox, user_id FROM email_challenges WHERE id = $1`, [id])).rows,
        ).toEqual([{ email: held, mailbox, user_id: account.id }]);
        const mail = await catcher.to(envelope, RESET_CODE_SUBJECT);
        expect(mail.headers.get('to')).toBe(mailbox);
        await completeReset(id.toUpperCase(), codeIn(mail)).expect(200);
        await login(typed, NEW_PASSWORD).expect(200);
      }
    }, 30_000);

    it('sets the new password and signs in with it, ending every other session and every other reset code of the account', async () => {
      const ada = await person('reset-ada');
      const elsewhere = await sessionFor(db, ada.id, SECRET_KEY);
      const first = await resetCode(ada.email);
      const second = await resetCode(ada.email);

      const done = await completeReset(first.id, first.code).expect(200);
      expect(done.body).toMatchObject({ token: expect.any(String), user: { id: ada.id, email: ada.email } });
      expect(String(done.headers['set-cookie'])).toContain('HttpOnly');
      expect(done.headers['cache-control']).toBe('no-store');
      for (const ended of [ada.session, elsewhere]) {
        expect((await me(ended).expect(401)).body.code).toBe('token_rejected');
      }
      await me(done.body.token as string).expect(200);
      expect(await liveSessions(ada.id)).toHaveLength(1);
      const { rows: reasons } = await db.query(
        `SELECT DISTINCT revoked_reason FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NOT NULL`,
        [ada.id],
      );
      expect(reasons).toEqual([{ revoked_reason: 'password_reset' }]);
      expect((await completeReset(second.id, second.code).expect(400)).body.code).toBe('code_expired');
      expect((await completeReset(first.id, first.code).expect(400)).body.code).toBe('code_expired');
      expect((await resetChallenges(ada.email)).rows.map((c) => [c.consumed, c.coded])).toEqual([
        [true, false],
        [true, false],
      ]);

      expect((await login(ada.email, ada.password).expect(401)).body.code).toBe('invalid_credentials');
      await login(ada.email, NEW_PASSWORD).expect(200);
      const notice = await catcher.to(ada.email, PASSWORD_CHANGED_SUBJECT);
      expect(notice.text).toContain('was just reset with a code sent to this address');
      const { rows: events } = await db.query(
        `SELECT payload FROM domain_events WHERE type = 'user.password_changed' AND actor_user_id = $1`,
        [ada.id],
      );
      expect(events).toEqual([{ payload: { via: 'reset' } }]);
    }, 30_000);

    it('checks the new password before it spends a guess', async () => {
      const bo = await person('reset-bo');
      const { id, code } = await resetCode(bo.email);
      expect((await completeReset(id, code, 'short').expect(400)).body.code).toBe('password_too_short');
      expect(
        (await completeReset(id, code, 'x'.repeat(passwords.MAX_PASSWORD_LENGTH + 1)).expect(400)).body.code,
      ).toBe('password_too_long');
      expect((await completeReset(id, code, breachedPassword()).expect(400)).body.code).toBe(
        'password_breached',
      );
      expect((await resetChallenges(bo.email)).rows[0]).toMatchObject({ attempts: 0, consumed: false });
      expect((await completeReset(id, wrong(code)).expect(400)).body).toMatchObject({
        code: 'code_invalid',
        attempts_left: 4,
      });
      const longest = `${NEW_PASSWORD}-${'y'.repeat(passwords.MAX_PASSWORD_LENGTH - NEW_PASSWORD.length - 1)}`;
      await completeReset(id, code, longest).expect(200);
      await login(bo.email, longest).expect(200);
    });

    it('gives a first password to an account made by Clerk or by a single sign-on this instance no longer uses', async () => {
      for (const [label, how] of [
        ['reset-first-clerk', { clerk: true }],
        ['reset-first-elsewhere', { issuer: ELSEWHERE }],
      ] as const) {
        const cy = await person(label);
        await withoutPassword(db, cy.id, how);
        const { id, code } = await resetCode(cy.email);
        await completeReset(id, code).expect(200);
        await login(cy.email, NEW_PASSWORD).expect(200);
      }
    });

    it('never gives a password to an account that signs in through the identity provider: its reset carries no code, however often it is sent', async () => {
      const di = await person('reset-provider');
      await withoutPassword(db, di.id, { issuer: ISSUER });
      const pending = await requestReset(di.email).expect(202);
      await catcher.to(di.email, USE_PROVIDER_SUBJECT);
      await db.query(
        `UPDATE email_challenges SET sent_at = ARRAY(SELECT at - interval '31 seconds' FROM unnest(sent_at) AS u(at)) WHERE id = $1`,
        [pending.body.challenge_id],
      );
      const again = await resendReset(pending.body.challenge_id as string).expect(202);
      expect(again.headers['cache-control']).toBe('no-store');
      await catcher.to(di.email, USE_PROVIDER_SUBJECT);
      expect((await completeReset(pending.body.challenge_id as string, '000000').expect(400)).body.code).toBe(
        'code_invalid',
      );
      const { rows } = await db.query(`SELECT hashed_password FROM users WHERE id = $1`, [di.id]);
      expect(rows).toEqual([{ hashed_password: null }]);

      const linked = await person('reset-linked-later');
      await withoutPassword(db, linked.id, { clerk: true });
      const before = await resetCode(linked.email);
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
         VALUES (gen_random_uuid(), $1, $2, 'sub-linked-later', NULL, now())`,
        [linked.id, ISSUER],
      );
      expect((await completeReset(before.id, before.code).expect(400)).body.code).toBe('code_expired');
      const { rows: still } = await db.query(`SELECT hashed_password FROM users WHERE id = $1`, [linked.id]);
      expect(still).toEqual([{ hashed_password: null }]);
    });

    it('ends a reset whose account no longer holds the address, or was deleted while it completed', async () => {
      const ed = await person('reset-moved');
      const moved = await resetCode(ed.email);
      await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [ed.id, unique('reset-moved-to')]);
      expect((await completeReset(moved.id, moved.code).expect(400)).body.code).toBe('code_expired');

      const fay = await person('reset-deleted');
      const doomed = await resetCode(fay.email);
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        await marker.query('BEGIN');
        expect((await markDeletion(sqlOverClient(marker), fay.id, false)).blockers).toEqual([]);
        const complete = completeReset(doomed.id, doomed.code).then((res) => res);
        await lockWaiters(1);
        await marker.query('COMMIT');
        expect((await complete).body.code).toBe('code_expired');
      } finally {
        await marker.end();
      }
      const { rows } = await db.query(
        `SELECT hashed_password, deleted_at IS NOT NULL AS deleted FROM users WHERE id = $1`,
        [fay.id],
      );
      expect(rows).toEqual([{ hashed_password: null, deleted: true }]);
      expect(await liveSessions(fay.id)).toEqual([]);
    });

    it('lets a reset that holds its account finish before a deletion mark waiting on it, which then takes the account, with no deadlock', async () => {
      const gus = await person('reset-before-mark');
      const pending = await resetCode(gus.email);
      const before = await deadlocks();
      const parked = holdQuery(/FOR NO KEY UPDATE OF u/, 'after');
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        const complete = completeReset(pending.id, pending.code).then((res) => res);
        await reached(parked.arrived, 'the reset holding its account');
        await marker.query('BEGIN');
        const mark = markDeletion(sqlOverClient(marker), gus.id, false);
        await lockWaiters(1);
        parked.release();
        expect((await complete).status).toBe(200);
        expect((await mark).blockers).toEqual([]);
        await marker.query('COMMIT');
      } finally {
        parked.restore();
        await marker.end();
      }
      expect(await deadlocksSince(before)).toBe(0);
      const { rows } = await db.query(`SELECT deleted_at IS NOT NULL AS deleted FROM users WHERE id = $1`, [
        gus.id,
      ]);
      expect(rows).toEqual([{ deleted: true }]);
      expect(await liveSessions(gus.id)).toEqual([]);
    });

    it('answers a reset asked while its account is being marked deleted as one for an unknown address, mailing nothing', async () => {
      const dee = await person('reset-while-marked');
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        await marker.query('BEGIN');
        expect((await markDeletion(sqlOverClient(marker), dee.id, false)).blockers).toEqual([]);
        const asked = requestReset(dee.email).then((res) => res);
        await lockWaiters(1, { until: asked });
        await marker.query('COMMIT');
        expect((await asked).status).toBe(202);
      } finally {
        await marker.end();
      }
      expect((await resetChallenges(dee.email)).rows).toEqual([
        expect.objectContaining({ user_id: null, coded: false }),
      ]);
      await pause(500);
      expect(mailTo(dee.email)).toEqual([]);
    });

    describe('codes asked for from more than one network', () => {
      const STRANGERS = ['203.0.113.7', '203.0.113.8'];

      it("keep a reset working for its owner while strangers on two other networks spend those networks' codes and guesses and pause the address", async () => {
        const al = await person('reset-network-al');
        for (const stranger of STRANGERS) {
          const challenges: Array<{ id: string; code: string }> = [];
          for (let i = 0; i < 3; i++) {
            const res = await requestReset(al.email, stranger).expect(202);
            challenges.push({ id: res.body.challenge_id as string, code: await codeTo(al.email) });
          }
          const refused = await requestReset(al.email, stranger).expect(429);
          expect(refused.body).toMatchObject({ code: 'too_many_codes', retry_after_s: expect.any(Number) });
          expect(Number(refused.headers['retry-after'])).toBe(refused.body.retry_after_s);
          for (const { id, code } of challenges.slice(0, 2)) {
            for (let i = 0; i < 5; i++) await completeReset(id, wrong(code)).expect(400);
          }
          const spent = challenges[2]!;
          expect((await completeReset(spent.id, wrong(spent.code)).expect(400)).body.code).toBe(
            'code_expired',
          );
        }
        for (let i = 0; i < 10; i++) await login(al.email, 'not-the-password-at-all').expect(401);
        await login(al.email, al.password).expect(401);

        const own = await resetCode(al.email);
        await completeReset(own.id, own.code).expect(200);
        await login(al.email, NEW_PASSWORD).expect(200);
      }, 60_000);

      it('stop at ten sends an hour and thirty guesses a day for an address from every network together', async () => {
        const flooded = unique('reset-flooded');
        for (let i = 0; i < 10; i++) await requestReset(flooded, `198.51.100.${i}`).expect(202);
        for (const from of ['198.51.100.10', undefined]) {
          expect((await requestReset(flooded, from).expect(429)).body.code).toBe('too_many_codes');
        }

        const guessed = await person('reset-guessed-out');
        const own = await resetCode(guessed.email);
        await db.query(
          `INSERT INTO email_challenges (id, purpose, email, mailbox, guessed_at, expires_at, created_at, consumed_at)
           VALUES (gen_random_uuid(), 'password_reset', $1, $1, array_fill(now() - interval '1 hour', ARRAY[29]),
                   now(), now() - interval '1 hour', now())`,
          [guessed.email],
        );
        const lastTry = await completeReset(own.id, wrong(own.code)).expect(400);
        expect(lastTry.body).toMatchObject({
          code: 'code_invalid',
          attempts_left: 0,
          retry_after_s: expect.any(Number),
        });
        expect(lastTry.body.retry_after_s).toBeGreaterThan(22 * 3600);
        expect(lastTry.headers['retry-after']).toBeUndefined();
        expect((await completeReset(own.id, own.code).expect(400)).body.code).toBe('code_expired');
        expect((await requestReset(guessed.email, '198.51.100.20').expect(429)).body.code).toBe(
          'too_many_codes',
        );
      });
    });

    describe('a password on the breached list', () => {
      const OWNER_NETWORK = '192.0.2.44';
      const STRANGER_NETWORK = '203.0.113.99';
      const breached = breachedPassword();
      const withBreached = async (label: string): Promise<Account> => {
        const account = await person(label);
        await db.query(`UPDATE users SET hashed_password = $2, password_checked_at = NULL WHERE id = $1`, [
          account.id,
          await passwords.hashPassword(breached),
        ]);
        return { ...account, password: breached };
      };

      it('is refused at sign-up before anything is spent on it, as is one too long to hash', async () => {
        for (const [password, code] of [
          [breached, 'password_breached'],
          ['x'.repeat(passwords.MAX_PASSWORD_LENGTH + 1), 'password_too_long'],
        ]) {
          const res = await http()
            .post('/api/auth/local/register')
            .send({ email: unique('breached-sign-up'), password })
            .expect(400);
          expect(res.body.code).toBe(code);
        }
      });

      it('signs nothing in, and emails the account a reset code its answer carries', async () => {
        const gil = await withBreached('breached-gil');
        const before = await liveSessions(gil.id);
        const res = await login(gil.email, gil.password).expect(403);
        expect(res.body).toMatchObject({
          code: 'password_breached',
          challenge_id: expect.any(String),
          resend_after: 30,
          expires_in: 600,
        });
        expect(await liveSessions(gil.id)).toEqual(before);
        const code = await codeTo(gil.email);
        await completeReset(res.body.challenge_id as string, code).expect(200);
        await login(gil.email, NEW_PASSWORD).expect(200);
      });

      it('tells a vouched account signing in with a breached password to ask an owner, emailing no code', async () => {
        const vouched = await insertAccount(db, 'breached-vouched', SECRET_KEY, { vouched: true });
        await db.query(`UPDATE users SET hashed_password = $2, password_checked_at = NULL WHERE id = $1`, [
          vouched.id,
          await passwords.hashPassword(breached),
        ]);
        const res = await login(vouched.email, breached).expect(403);
        expect(res.body).toEqual({
          detail:
            'That password appears in known data breaches, so it can no longer sign in. Ask an owner of this Sarati to set a new one for you.',
          code: 'password_breached',
        });
        expect((await resetChallenges(vouched.email)).rows).toEqual([]);
        await pause(500);
        expect(mailTo(vouched.email)).toEqual([]);
      });

      it('tells an account at a Clerk placeholder address the same, and never mails that address a code asked for either', async () => {
        const email = 'user_placeholderbreached01@users.clerk.local';
        const holder = await insertAccount(db, 'breached-placeholder', SECRET_KEY, { email });
        await db.query(`UPDATE users SET hashed_password = $2, password_checked_at = NULL WHERE id = $1`, [
          holder.id,
          await passwords.hashPassword(breached),
        ]);
        const res = await login(email, breached).expect(403);
        expect(res.body.detail).toContain('Ask an owner of this Sarati to set a new one for you.');
        expect(res.body).not.toHaveProperty('challenge_id');
        const asked = await http().post('/api/auth/local/password-reset').send({ email });
        const unknown = await http()
          .post('/api/auth/local/password-reset')
          .send({ email: unique('nobody') });
        expect([asked.status, Object.keys(asked.body as object)]).toEqual([
          unknown.status,
          Object.keys(unknown.body as object),
        ]);
        expect(asked.status).toBe(202);
        await pause(500);
        expect(mailTo(email)).toEqual([]);
      });

      it('carries the code already on its way at the next sign-in, and once no more codes can be sent, still answers breached, saying how long to wait', async () => {
        const kay = await withBreached('breached-kay');
        const first = await login(kay.email, kay.password).expect(403);
        await codeTo(kay.email);
        const again = await login(kay.email, kay.password).expect(403);
        expect(again.body).toMatchObject({
          code: 'password_breached',
          challenge_id: first.body.challenge_id,
        });
        await pause(500);
        expect(mailTo(kay.email).filter((m) => m.subject === RESET_CODE_SUBJECT)).toHaveLength(1);

        const lapse = (id: unknown) =>
          db.query(`UPDATE email_challenges SET expires_at = now() WHERE id = $1`, [id]);
        await lapse(first.body.challenge_id);
        const second = await login(kay.email, kay.password).expect(403);
        expect(second.body.challenge_id).not.toBe(first.body.challenge_id);
        await lapse(second.body.challenge_id);
        const third = await login(kay.email, kay.password).expect(403);
        await lapse(third.body.challenge_id);

        const refused = await login(kay.email, kay.password).expect(403);
        expect(refused.body).toMatchObject({ code: 'password_breached', retry_after_s: expect.any(Number) });
        expect(refused.headers['retry-after']).toBeUndefined();
        expect(refused.body.challenge_id).toBeUndefined();
        expect(refused.body.retry_after_s).toBeGreaterThan(59 * 60);
      });

      it("never hands a breached sign-in from another network the reset its owner began, so the owner's code still completes", async () => {
        const bea = await withBreached('breached-bea');
        const own = await requestReset(bea.email, OWNER_NETWORK).expect(202);
        const code = await codeTo(bea.email);
        const again = await login(bea.email, bea.password, OWNER_NETWORK).expect(403);
        expect(again.body.challenge_id).toBe(own.body.challenge_id);

        const stranger = await login(bea.email, bea.password, STRANGER_NETWORK).expect(403);
        expect(stranger.body).toMatchObject({ code: 'password_breached', challenge_id: expect.any(String) });
        expect(stranger.body.challenge_id).not.toBe(own.body.challenge_id);
        const theirs = await codeTo(bea.email);
        for (let i = 0; i < 5; i++) {
          await completeReset(stranger.body.challenge_id as string, wrong(theirs)).expect(400);
        }
        await completeReset(own.body.challenge_id as string, code).expect(200);
        await requestReset(bea.email, OWNER_NETWORK).expect(202);
      });

      it('answers a breached sign-in that reached its account while it was being marked deleted as a wrong password, issuing nothing', async () => {
        const eli = await withBreached('breached-while-marked');
        const marker = new Client({ connectionString: databaseUrl });
        await marker.connect();
        let res: request.Response;
        try {
          await marker.query('BEGIN');
          expect((await markDeletion(sqlOverClient(marker), eli.id, false)).blockers).toEqual([]);
          const signIn = login(eli.email, eli.password).then((answer) => answer);
          await lockWaiters(1, { until: signIn });
          await marker.query('COMMIT');
          res = await signIn;
        } finally {
          await marker.end();
        }
        expect({ status: res.status, code: res.body.code }).toEqual({
          status: 401,
          code: 'invalid_credentials',
        });
        expect((await resetChallenges(eli.email)).rows).toEqual([]);
        await pause(500);
        expect(mailTo(eli.email)).toEqual([]);
      });

      it('signs nothing in for an account an earlier release gave an address mail cannot be sent to, and offers it no code', async () => {
        const uma = await withBreached('breached-undeliverable');
        const held = `ü${uma.email}`;
        await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [uma.id, held]);
        const res = await login(held, uma.password).expect(403);
        expect(res.body).toEqual({
          detail: expect.stringContaining('Ask an owner of this Sarati to set a new one for you.'),
          code: 'password_breached',
        });
        expect((await resetChallenges(held)).rows).toEqual([]);
      });

      it('is checked again at sign-in a week after its last check, or once the password changed since', async () => {
        const hal = await withBreached('breached-hal');
        await db.query(
          `UPDATE users SET password_checked_at = now(), updated_at = now() - interval '1 minute' WHERE id = $1`,
          [hal.id],
        );
        await login(hal.email, hal.password).expect(200);
        await db.query(`UPDATE users SET password_checked_at = now() - interval '7 days' WHERE id = $1`, [
          hal.id,
        ]);
        await login(hal.email, hal.password).expect(403);
        await db.query(
          `UPDATE users SET password_checked_at = now(), updated_at = now() + interval '1 second' WHERE id = $1`,
          [hal.id],
        );
        await login(hal.email, hal.password).expect(403);
      });

      it('records a clean password as checked when it signs in', async () => {
        const ivy = await person('breached-clean');
        await db.query(`UPDATE users SET password_checked_at = NULL WHERE id = $1`, [ivy.id]);
        await login(ivy.email, ivy.password).expect(200);
        const { rows } = await db.query(
          `SELECT password_checked_at > now() - interval '1 minute' AS fresh FROM users WHERE id = $1`,
          [ivy.id],
        );
        expect(rows).toEqual([{ fresh: true }]);
      });

      it('is refused by the operator CLI, which sets a clean one', async () => {
        const jo = await person('breached-cli');
        const refused = await runCli('set-password.cli.ts', [jo.email], `${breached}\n${breached}\n`);
        expect(refused.code).not.toBe(0);
        expect(refused.out).toContain('appears in known data breaches');
        const set = await runCli('set-password.cli.ts', [jo.email], `${NEW_PASSWORD}\n${NEW_PASSWORD}\n`);
        expect(set).toEqual({ code: 0, out: expect.stringContaining('Every session was signed out.') });
        await login(jo.email, NEW_PASSWORD).expect(200);
      }, 60_000);
    });

    describe('wrong passwords', () => {
      const failuresRows = () =>
        db.query<{ key_hash: Buffer; failures: number; paused: boolean }>(
          `SELECT key_hash, failures, coalesce(paused_until > now(), false) AS paused FROM sign_in_failures ORDER BY key_hash`,
        );
      const missTimes = async (email: string, times: number): Promise<number[]> => {
        const statuses: number[] = [];
        for (let i = 0; i < times; i++) statuses.push((await login(email, 'not-the-password-at-all')).status);
        return statuses;
      };

      beforeEach(async () => {
        await db.query(`DELETE FROM sign_in_failures`);
      });

      it('pause an address after ten in an hour, alike whether it has an account, and email the account once', async () => {
        const kim = await person('pause-kim');
        const nobody = unique('pause-nobody');
        expect(await missTimes(kim.email, 10)).toEqual(Array(10).fill(401));
        expect(await missTimes(nobody, 10)).toEqual(Array(10).fill(401));

        const right = await login(kim.email, kim.password).expect(401);
        const unknown = await login(nobody, kim.password).expect(401);
        expect(right.body).toEqual(unknown.body);
        expect(right.body.code).toBe('invalid_credentials');
        await missTimes(kim.email, 2);

        const notice = await catcher.to(kim.email, SIGN_IN_PAUSED_SUBJECT);
        expect(notice.text).toContain('paused for 60 minutes');
        await pause(500);
        expect(mailTo(kim.email).filter((m) => m.subject === SIGN_IN_PAUSED_SUBJECT)).toHaveLength(1);
        expect(mailTo(nobody)).toEqual([]);

        const { rows } = await failuresRows();
        expect(
          rows.map((r) => ({ bytes: r.key_hash.length, failures: r.failures, paused: r.paused })),
        ).toEqual([
          { bytes: 32, failures: 10, paused: true },
          { bytes: 32, failures: 10, paused: true },
        ]);
        const { rows: columns } = await db.query(
          `SELECT column_name FROM information_schema.columns WHERE table_name = 'sign_in_failures' ORDER BY 1`,
        );
        expect(columns.map((c: { column_name: string }) => c.column_name)).toEqual([
          'failures',
          'key_hash',
          'paused_until',
          'updated_at',
          'window_started_at',
        ]);

        await me(kim.session).expect(200);
        const { id, code } = await resetCode(kim.email);
        await completeReset(id, code).expect(200);
        await login(kim.email, NEW_PASSWORD).expect(200);
        expect((await failuresRows()).rows).toHaveLength(1);
      }, 60_000);

      it('pause every spelling of one mailbox together, and email the account at the address it holds', async () => {
        const una = await person('pause-kin-idn');
        const local = una.email.split('@')[0]!;
        const unicode = `${local}@bücher.example`;
        await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [una.id, unicode]);
        const spellings = [
          unicode,
          `${local}@xn--bcher-kva.example`,
          `${local}@XN--BCHER-KVA.EXAMPLE`,
          `${local.toUpperCase()}@BÜCHER.example`,
          `${local.replace('k', '\u212A')}@bücher.example`,
        ];
        for (let i = 0; i < 10; i++) {
          await login(spellings[(i + 2) % spellings.length]!, 'not-the-password-at-all').expect(401);
        }
        for (const email of spellings) await login(email, una.password).expect(401);
        expect((await failuresRows()).rows.map((r) => [r.failures, r.paused])).toEqual([[10, true]]);
        const notice = await catcher.to(unicode, SIGN_IN_PAUSED_SUBJECT);
        expect(notice.headers.get('to')).toBe(`${local}@xn--bcher-kva.example`);
      }, 60_000);

      it('are each counted before they are judged, so of guesses at once only those within the ten are judged', async () => {
        const pat = await person('pause-at-once');
        await missTimes(pat.email, 1);
        const judged = jest.spyOn(passwords, 'verifyPassword');
        const holder = new Client({ connectionString: databaseUrl });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query(`SELECT 1 FROM sign_in_failures FOR UPDATE`);
          const guesses = Array.from({ length: 15 }, () =>
            login(pat.email, 'not-the-password-at-all').then((res) => res.status),
          );
          await lockWaiters(15);
          await holder.query('COMMIT');
          expect(await Promise.all(guesses)).toEqual(Array(15).fill(401));
        } finally {
          await holder.end();
        }
        expect(judged).toHaveBeenCalledTimes(9);
        judged.mockRestore();
        expect((await failuresRows()).rows.map((r) => [r.failures, r.paused])).toEqual([[10, true]]);
        await login(pat.email, pat.password).expect(401);
      }, 60_000);

      it('pause an account without a password as an unknown address, emailing it nothing', async () => {
        const ned = await person('pause-no-password');
        await withoutPassword(db, ned.id, { issuer: ISSUER });
        expect(await missTimes(ned.email, 10)).toEqual(Array(10).fill(401));
        expect((await failuresRows()).rows.map((r) => r.paused)).toEqual([true]);
        await pause(500);
        expect(mailTo(ned.email)).toEqual([]);
      }, 60_000);

      it('count from the first in an hour, and pause for an hour', async () => {
        const lee = await person('pause-lee');
        await missTimes(lee.email, 9);
        await db.query(`UPDATE sign_in_failures SET window_started_at = now() - interval '61 minutes'`);
        await missTimes(lee.email, 1);
        expect((await failuresRows()).rows.map((r) => [r.failures, r.paused])).toEqual([[1, false]]);
        await login(lee.email, lee.password).expect(200);
        expect((await failuresRows()).rows).toEqual([]);

        await missTimes(lee.email, 10);
        await login(lee.email, lee.password).expect(401);
        await db.query(`UPDATE sign_in_failures SET paused_until = now() - interval '1 second'`);
        await login(lee.email, lee.password).expect(200);
      }, 60_000);

      it('are forgotten a day after the last', async () => {
        await missTimes(unique('pause-swept'), 1);
        const aged = (await failuresRows()).rows.map((r) => r.key_hash);
        expect(aged).toHaveLength(1);
        await db.query(`UPDATE sign_in_failures SET updated_at = now() - interval '25 hours'`);
        await missTimes(unique('pause-kept'), 1);
        await sweepSignInFailures(app.get(DataSource).manager);
        const left = (await failuresRows()).rows.map((r) => r.key_hash);
        expect(left).toHaveLength(1);
        expect(left).not.toEqual(aged);
      });

      it('are cleared by the operator CLI', async () => {
        const mo = await person('pause-cli');
        await missTimes(mo.email, 10);
        await login(mo.email, mo.password).expect(401);
        const keyless = await runCli(
          'set-password.cli.ts',
          [mo.email],
          `${NEW_PASSWORD}\n${NEW_PASSWORD}\n`,
          {
            ENVIRONMENT: 'production',
          },
        );
        expect(keyless).toEqual({ code: 1, out: expect.stringContaining('SECRET_KEY is not set') });
        await login(mo.email, mo.password).expect(401);
        const set = await runCli('set-password.cli.ts', [mo.email], `${NEW_PASSWORD}\n${NEW_PASSWORD}\n`);
        expect(set.code).toBe(0);
        await login(mo.email, NEW_PASSWORD).expect(200);
      }, 60_000);
    });
  });

  describe('on an instance that sends no mail', () => {
    let app: INestApplication;
    const http = () => request(app.getHttpServer());

    beforeAll(async () => {
      app = await bootApp(databaseUrl, {});
    }, 30_000);

    afterAll(async () => {
      await app.close();
    });

    it('offers no reset, and refuses one', async () => {
      expect((await http().get('/api/auth/local/status').expect(200)).body.password_reset).toBe(false);
      const res = await http()
        .post('/api/auth/local/password-reset')
        .send({ email: unique('no-mail') })
        .expect(404);
      expect(res.body.code).toBe('password_reset_unavailable');
    });

    it('refuses a breached password at sign-in with no code to wait for', async () => {
      const nan = await person('no-mail-breached');
      await db.query(`UPDATE users SET hashed_password = $2, password_checked_at = NULL WHERE id = $1`, [
        nan.id,
        await passwords.hashPassword(breachedPassword()),
      ]);
      const res = await http()
        .post('/api/auth/local/login')
        .send({ email: nan.email, password: breachedPassword() })
        .expect(403);
      expect(res.body.code).toBe('password_breached');
      expect(res.body.challenge_id).toBeUndefined();
    });
  });
});

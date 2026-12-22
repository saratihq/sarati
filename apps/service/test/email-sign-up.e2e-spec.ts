import crypto, { createHmac, hkdfSync, randomBytes } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { networkKeyOf, sweepChallenges } from '../src/auth/email-challenges';
import { SENDS_PER_NETWORK_PER_HOUR } from '../src/auth/limits';
import { configureApp } from '../src/bootstrap';
import {
  INVITE_EMAILED_EVENT,
  INVITES_MAILED_PER_ORG_PER_DAY,
  INVITES_MAILED_PER_ROOT_PER_DAY,
} from '../src/orgs/invite-mail-budget';
import { insertAccount, type Account } from './support/accounts';
import { listenOnLoopback } from './support/listen';
import { lockProbes, pause } from './support/lock-probes';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { ACCOUNT_EXISTS_SUBJECT, CODE_SUBJECT, codeIn } from './support/sign-up';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-email-sign-up-codes';
const THIS_NETWORK = networkKeyOf(SECRET_KEY, '127.0.0.1');
const FRONTEND_URL = 'http://127.0.0.1:3999';
const CLIENT_ORIGIN = 'http://localhost:3100';
const PASSWORD = 'a-long-enough-passphrase';
const MAIL_VARS = ['SMTP_HOST', 'SMTP_PORT', 'EMAIL_FROM'];

async function bootApp(databaseUrl: string, mail: Record<string, string>): Promise<INestApplication> {
  for (const name of MAIL_VARS) delete process.env[name];
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl,
    PGBOSS_ENABLED: 'false',
    DBOS_ENABLED: 'false',
    MOCK_AUTH: 'false',
    LOCAL_AUTH_ENABLED: 'true',
    SECRET_KEY,
    FRONTEND_URL,
    DRIFT_POLL_INTERVAL_SECONDS: '0',
    CORS_ORIGINS: CLIENT_ORIGIN,
    ...mail,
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
  await listenOnLoopback(app);
  return app;
}

const unique = (label: string): string => `${label}-${randomBytes(4).toString('hex')}@e2e.local`;

/** The answer as the caller sees it, the challenge id aside: status, the headers that describe it, and the body byte for byte. */
const shapeOf = (res: request.Response) => ({
  status: res.status,
  type: res.headers['content-type'] as unknown,
  cache: res.headers['cache-control'] as unknown,
  length: res.headers['content-length'] as unknown,
  body: res.text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>'),
});

/** A password sign-up proves its address with an emailed code before any account exists, under the one admission rule (constitution rows 20, 22 and 31). */
describe('email sign-up (e2e, isolated DB)', () => {
  let databaseUrl = '';
  let db: Client;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
  });

  afterAll(async () => {
    await db.end();
    for (const name of MAIL_VARS) delete process.env[name];
    process.env.DATABASE_URL = ADMIN_URL;
  });

  const count = async (sql: string, params: unknown[] = []): Promise<number> =>
    (await db.query(sql, params)).rows.length;
  /** Moves every send of challenge `id` `by` into the past, so its next may go. */
  const backdateSends = (id: string, by = '31 seconds') =>
    db.query(
      `UPDATE email_challenges
          SET sent_at = ARRAY(SELECT at - $2::interval FROM unnest(sent_at) WITH ORDINALITY AS u(at, n) ORDER BY n)
        WHERE id = $1`,
      [id, by],
    );
  const challengesOf = (email: string) =>
    db.query<{
      id: string;
      code_hash: string | null;
      hashed_password: string | null;
      name: string | null;
      invite_token: string | null;
      attempts: number;
      sends: number;
      consumed: boolean;
    }>(
      `SELECT id, code_hash, hashed_password, name, invite_token, attempts, sends, consumed_at IS NOT NULL AS consumed
         FROM email_challenges WHERE email = $1 ORDER BY created_at`,
      [email],
    );

  describe('on an instance that sends mail', () => {
    let app: INestApplication;
    let catcher: MailCatcher;
    let owner: { id: string; session: string };
    const http = () => request(app.getHttpServer());
    const { lockWaiters } = lockProbes(
      () => app,
      () => db,
    );

    const register = (body: { email: string; invite_token?: string; name?: string }) =>
      http()
        .post('/api/auth/local/register')
        .send({ password: PASSWORD, ...body });
    const verify = (challengeId: string, code: string) =>
      http().post('/api/auth/local/register/verify').send({ challenge_id: challengeId, code });
    const resend = (challengeId: string) =>
      http().post('/api/auth/local/register/resend').send({ challenge_id: challengeId });
    const codeFor = async (email: string): Promise<string> => codeIn(await catcher.to(email, CODE_SUBJECT));
    const wrong = (...codes: string[]): string => {
      let guess = codes[0]!;
      do {
        guess = String((Number(guess) + 1) % 1_000_000).padStart(6, '0');
      } while (codes.includes(guess));
      return guess;
    };

    const orgOf = async (session: string, name: string): Promise<string> =>
      (await http().post('/api/orgs').set('Authorization', `Bearer ${session}`).send({ name }).expect(201))
        .body.id as string;
    /** An invite to `email` into a new org of `by`: its token, id and org. */
    const inviteTo = async (
      email: string,
      by: { session: string } = owner,
    ): Promise<{ token: string; id: string; orgId: string }> => {
      const orgId = await orgOf(by.session, `Org for ${email}`);
      const res = await http()
        .post(`/api/orgs/${orgId}/invites`)
        .set('Authorization', `Bearer ${by.session}`)
        .send({ email, role: 'member' })
        .expect(201);
      return { token: res.body.token as string, id: res.body.id as string, orgId };
    };
    /** A sign-up through a new invite to `email`, waiting for its code: the challenge id and the invite. */
    const pending = async (email: string) => {
      const invite = await inviteTo(email);
      const res = await register({ email, invite_token: invite.token }).expect(202);
      return { challengeId: res.body.challenge_id as string, invite };
    };

    beforeAll(async () => {
      catcher = await startMailCatcher();
      app = await bootApp(databaseUrl, {
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(catcher.port),
        EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
      });
    }, 30_000);

    afterAll(async () => {
      await app.close();
      await catcher.close();
    });

    it('opens the first account at once, with no code, though the instance sends mail', async () => {
      const res = await register({ email: 'first@e2e.local', name: 'First' }).expect(201);
      expect(res.body).toMatchObject({ token: expect.any(String), user: { email: 'first@e2e.local' } });
      expect(await count(`SELECT 1 FROM email_challenges`)).toBe(0);
      owner = { id: res.body.user.id as string, session: res.body.token as string };
    });

    it("makes no account through an invite until the code emailed to its address is entered, then opens it signed in, in the invite's organization, sharing its inviter's invite emails", async () => {
      const email = unique('joiner');
      const invite = await inviteTo(email);
      const res = await register({ email: email.toUpperCase(), name: 'Joiner', invite_token: invite.token });

      expect(res.status).toBe(202);
      expect(res.body).toEqual({
        challenge_id: expect.any(String),
        resend_after: 30,
        expires_in: 600,
        resends_left: 2,
      });
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(await count(`SELECT 1 FROM users WHERE email = $1`, [email])).toBe(0);
      const mail = await catcher.to(email, CODE_SUBJECT);
      const code = codeIn(mail);
      expect(mail.subject).not.toContain(code);
      expect(mail.text).toContain('The code works for 10 minutes.');

      const [row] = (await challengesOf(email)).rows;
      const key = Buffer.from(hkdfSync('sha256', SECRET_KEY, '', 'sarati:email-code', 32));
      expect(row).toMatchObject({
        id: res.body.challenge_id,
        code_hash: createHmac('sha256', key).update(`${row!.id}.sign_up.${code}`).digest('hex'),
        hashed_password: expect.stringMatching(/^scrypt\$/),
        name: 'Joiner',
        attempts: 0,
        sends: 1,
        consumed: false,
      });

      const missed = await verify(row!.id, wrong(code)).expect(400);
      expect(missed.body).toMatchObject({ code: 'code_invalid', attempts_left: 4 });
      const opened = await verify(row!.id, code).expect(201);
      expect(opened.body).toMatchObject({
        token: expect.any(String),
        user: { email, name: 'Joiner' },
        joined_org_id: invite.orgId,
      });
      expect(String(opened.headers['set-cookie'])).toMatch(/^sarati_refresh=/);
      await http()
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${opened.body.token as string}`)
        .expect(200);

      const user = opened.body.user.id as string;
      expect((await db.query(`SELECT email_verified FROM users WHERE id = $1`, [user])).rows).toEqual([
        { email_verified: true },
      ]);
      expect(
        await count(`SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2 AND role = 'member'`, [
          invite.orgId,
          user,
        ]),
      ).toBe(1);
      expect(
        (
          await db.query(
            `SELECT payload ->> 'admission_root' AS root FROM domain_events WHERE type = 'user.provisioned' AND subject_id = $1`,
            [user],
          )
        ).rows,
      ).toEqual([{ root: owner.id }]);
      expect((await challengesOf(email)).rows).toEqual([
        expect.objectContaining({
          code_hash: null,
          hashed_password: null,
          name: null,
          invite_token: null,
          consumed: true,
        }),
      ]);
      expect((await verify(row!.id, code).expect(400)).body.code).toBe('code_expired');
      await http().post('/api/auth/local/login').send({ email, password: PASSWORD }).expect(200);
    });

    it('sends a code, not the account-exists note, to an address only a vouched account holds, and its code opens a confirmed account beside it, which password sign-in then reaches', async () => {
      const vouched = await insertAccount(db, 'vouched-only', SECRET_KEY, { vouched: true });
      const invite = await inviteTo(vouched.email);
      const res = await register({ email: vouched.email, invite_token: invite.token }).expect(202);
      const code = await codeFor(vouched.email);
      expect(
        catcher.messages.filter(
          (mail) => mail.to.includes(vouched.email) && mail.subject === ACCOUNT_EXISTS_SUBJECT,
        ),
      ).toEqual([]);
      const opened = await verify(res.body.challenge_id as string, code).expect(201);
      const prover = opened.body.user.id as string;
      expect(prover).not.toBe(vouched.id);
      expect(opened.body.joined_org_id).toBe(invite.orgId);
      expect(
        (
          await db.query(
            `SELECT id, email_verified, email_vouched FROM users WHERE lower(email) = $1 ORDER BY email_verified`,
            [vouched.email],
          )
        ).rows,
      ).toEqual([
        { id: vouched.id, email_verified: false, email_vouched: true },
        { id: prover, email_verified: true, email_vouched: false },
      ]);
      const login = (password: string) =>
        http().post('/api/auth/local/login').send({ email: vouched.email, password });
      expect((await login(PASSWORD).expect(200)).body.user.id).toBe(prover);
      expect((await login(vouched.password).expect(401)).body.code).toBe('invalid_credentials');
    });

    it('opens a confirmed account from a sign-up’s code sent while this Sarati sent mail, even once it no longer does', async () => {
      const email = unique('mail-then-none');
      const { challengeId } = await pending(email);
      const code = await codeFor(email);
      const saved = Object.fromEntries(MAIL_VARS.map((name) => [name, process.env[name]]));
      const offline = await bootApp(databaseUrl, {});
      try {
        expect(
          (await request(offline.getHttpServer()).get('/api/auth/local/status').expect(200)).body
            .email_delivery,
        ).toBe(false);
        const opened = await request(offline.getHttpServer())
          .post('/api/auth/local/register/verify')
          .send({ challenge_id: challengeId, code })
          .expect(201);
        expect(
          (
            await db.query(`SELECT email_verified, email_vouched FROM users WHERE id = $1`, [
              opened.body.user.id,
            ])
          ).rows,
        ).toEqual([{ email_verified: true, email_vouched: false }]);
      } finally {
        await offline.close();
        Object.assign(process.env, saved);
      }
    });

    it('emails an address that already has an account that it does, behind the answer a new address gets, byte for byte but its id, and no code opens anything', async () => {
      const taken = await insertAccount(db, 'taken', SECRET_KEY);
      const fresh = unique('fresh');
      const [heldInvite, freshInvite] = [await inviteTo(taken.email), await inviteTo(fresh)];

      const held = await register({ email: taken.email, invite_token: heldInvite.token });
      const free = await register({ email: fresh, invite_token: freshInvite.token });
      expect(shapeOf(held)).toEqual(shapeOf(free));
      expect(held.status).toBe(202);

      const notice = await catcher.to(taken.email, ACCOUNT_EXISTS_SUBJECT);
      expect(notice.text).toContain('It already has one, so no new account was made.');
      expect(notice.text).toContain('Sign in with your password.');
      expect(notice.text).toContain(
        `Sign in and open the invite: ${FRONTEND_URL}/login?redirect_url=%2Fjoin%2F${heldInvite.token}`,
      );
      const code = await codeFor(fresh);
      expect(
        catcher.messages.filter((mail) => mail.to.includes(taken.email) && mail.subject === CODE_SUBJECT),
      ).toEqual([]);
      expect((await challengesOf(taken.email)).rows).toEqual([
        expect.objectContaining({ code_hash: null, hashed_password: null, name: null }),
      ]);

      const heldId = held.body.challenge_id as string;
      const freeId = free.body.challenge_id as string;
      expect(shapeOf(await verify(heldId, code))).toEqual(shapeOf(await verify(freeId, wrong(code))));
      for (let left = 3; left >= 0; left--) {
        const res = await verify(heldId, String(left).repeat(6)).expect(400);
        expect(res.body).toMatchObject({ code: 'code_invalid', attempts_left: left });
      }
      expect((await verify(heldId, code).expect(400)).body.code).toBe('code_expired');
      expect(await count(`SELECT 1 FROM users WHERE lower(email) = $1`, [taken.email])).toBe(1);
    });

    it('measures a name as the database counts it, refusing one too long before anything is written, the same for an address with an account, and keeping one that fits whole', async () => {
      const taken = await insertAccount(db, 'long-name', SECRET_KEY);
      const fresh = unique('long-name');
      const [heldInvite, freshInvite] = [await inviteTo(taken.email), await inviteTo(fresh)];
      const signUps = (name: string) =>
        Promise.all([
          register({ email: taken.email, invite_token: heldInvite.token, name }),
          register({ email: fresh, invite_token: freshInvite.token, name }),
        ]);

      const [heldLong, freeLong] = await signUps('a\uFE0F'.repeat(80));
      expect(shapeOf(heldLong)).toEqual(shapeOf(freeLong));
      expect(freeLong.status).toBe(400);
      expect(
        await count(`SELECT 1 FROM email_challenges WHERE email IN ($1, $2)`, [taken.email, fresh]),
      ).toBe(0);

      const fits = 'a\uFE0F'.repeat(40);
      const [held, free] = await signUps(fits);
      expect(shapeOf(held)).toEqual(shapeOf(free));
      expect(free.status).toBe(202);
      expect((await challengesOf(fresh)).rows[0]!.name).toBe(fits);
    });

    it('takes as long to answer a sign-up for an address with an account as for a new one', async () => {
      const inviter = await insertAccount(db, 'timing-inviter', SECRET_KEY);
      const addresses = 6;
      const held = (
        await Promise.all(
          Array.from({ length: addresses }, () => insertAccount(db, 'timing-held', SECRET_KEY)),
        )
      ).map((account) => account.email);
      const fresh = Array.from({ length: addresses }, () => unique('timing-fresh'));
      const tokens = new Map(
        await Promise.all(
          [...held, ...fresh].map(async (email) => [email, (await inviteTo(email, inviter)).token] as const),
        ),
      );
      const timed = async (email: string): Promise<number> => {
        const started = process.hrtime.bigint();
        const res = await register({ email, invite_token: tokens.get(email) });
        expect(res.status).toBe(202);
        return Number(process.hrtime.bigint() - started) / 1e6;
      };

      // Each pair asks at once, either side first in turn, so whatever load there is weighs on both alike.
      const fasterBy20Percent = { held: 0, fresh: 0 };
      for (let round = 0; round < SENDS_PER_NETWORK_PER_HOUR; round++) {
        for (let i = 0; i < addresses; i++) {
          const heldFirst = (round + i) % 2 === 0;
          const [firstMs, secondMs] = await Promise.all(
            (heldFirst ? [held[i]!, fresh[i]!] : [fresh[i]!, held[i]!]).map(timed),
          );
          const [heldMs, freshMs] = heldFirst ? [firstMs!, secondMs!] : [secondMs!, firstMs!];
          if (heldMs < 0.8 * freshMs) fasterBy20Percent.held++;
          if (freshMs < 0.8 * heldMs) fasterBy20Percent.fresh++;
        }
      }
      // Noise wins pairs for either side alike; a path that skips work wins nearly every one.
      expect(Math.abs(fasterBy20Percent.held - fasterBy20Percent.fresh)).toBeLessThan(
        0.7 * addresses * SENDS_PER_NETWORK_PER_HOUR,
      );
    });

    it('counts a wrong code against five guesses, refuses an expired code until a new one is sent and a challenge past 30 minutes for good, and never spends a guess on a malformed code', async () => {
      const guessed = unique('guessed');
      const { challengeId } = await pending(guessed);
      const code = await codeFor(guessed);
      await verify(challengeId, '12345').expect(400);
      await verify(challengeId, 'abcdef').expect(400);
      expect((await challengesOf(guessed)).rows[0]!.attempts).toBe(0);
      for (let left = 4; left >= 0; left--) {
        const res = await verify(challengeId, wrong(code)).expect(400);
        expect(res.body).toEqual({
          detail: "That code isn't right.",
          code: 'code_invalid',
          attempts_left: left,
        });
      }
      expect((await verify(challengeId, code).expect(400)).body).toEqual({
        detail: 'This code can no longer be used. Ask for a new one.',
        code: 'code_expired',
      });
      expect(Object.keys((await resend(challengeId).expect(400)).body).sort()).toEqual(['code', 'detail']);
      expect(await count(`SELECT 1 FROM users WHERE email = $1`, [guessed])).toBe(0);

      const lapsed = unique('lapsed');
      const late = await pending(lapsed);
      const stale = await codeFor(lapsed);
      await db.query(`UPDATE email_challenges SET expires_at = now() - interval '1 second' WHERE id = $1`, [
        late.challengeId,
      ]);
      await backdateSends(late.challengeId);
      expect((await verify(late.challengeId, stale).expect(400)).body.code).toBe('code_expired');
      expect((await challengesOf(lapsed)).rows[0]!.attempts).toBe(0);
      await resend(late.challengeId).expect(202);
      await verify(late.challengeId, await codeFor(lapsed)).expect(201);

      const old = unique('old');
      const aged = await pending(old);
      const oldCode = await codeFor(old);
      await db.query(`UPDATE email_challenges SET created_at = now() - interval '31 minutes' WHERE id = $1`, [
        aged.challengeId,
      ]);
      expect((await verify(aged.challengeId, oldCode).expect(400)).body.code).toBe('code_expired');
      expect((await resend(aged.challengeId).expect(400)).body.code).toBe('code_expired');
      expect((await verify(randomBytes(4).toString('hex'), oldCode).expect(400)).body.code).toBe(
        'code_expired',
      );
    });

    it('sends again only 30 seconds after the last send and three times in all, each new code ending the one before and keeping its guesses', async () => {
      const email = unique('resent');
      const { challengeId } = await pending(email);
      const first = await codeFor(email);
      await verify(challengeId, wrong(first)).expect(400);

      const soon = await resend(challengeId).set('Origin', CLIENT_ORIGIN).expect(429);
      expect(soon.body).toMatchObject({ code: 'resend_too_soon', retry_after_s: expect.any(Number) });
      expect(Number(soon.headers['retry-after'])).toBeGreaterThan(25);
      expect(Number(soon.headers['retry-after'])).toBeLessThanOrEqual(30);
      expect(soon.headers['access-control-allow-origin']).toBe(CLIENT_ORIGIN);
      expect(String(soon.headers['access-control-expose-headers']).split(',')).toContain('Retry-After');

      const backdate = () => backdateSends(challengeId);
      await backdate();
      const again = await resend(challengeId).expect(202);
      expect(again.body).toEqual({
        challenge_id: challengeId,
        resend_after: 30,
        expires_in: 600,
        resends_left: 1,
      });
      const second = await codeFor(email);
      expect((await verify(challengeId, first).expect(400)).body).toMatchObject({
        code: 'code_invalid',
        attempts_left: 3,
      });
      await verify(challengeId, wrong(second)).expect(400);
      await backdate();
      expect((await resend(challengeId).expect(202)).body.resends_left).toBe(0);
      const third = await codeFor(email);
      await backdate();
      const spent = await resend(challengeId).expect(429);
      expect(spent.body.code).toBe('too_many_codes');
      expect(spent.body.retry_after_s).toBe(Number(spent.headers['retry-after']));
      expect(spent.body.retry_after_s).toBeGreaterThan(3600 - 2 * 60);
      expect(spent.body.retry_after_s).toBeLessThanOrEqual(3600 - 93);
      expect((await challengesOf(email)).rows[0]).toMatchObject({ sends: 3, attempts: 3 });
      await verify(challengeId, third).expect(201);
    });

    it('draws a resent code again when the draw repeats the code it replaces, so that code still ends', async () => {
      const email = unique('redrawn');
      const invite = await inviteTo(email, await insertAccount(db, 'redraw-inviter', SECRET_KEY));
      const challengeId = (await register({ email, invite_token: invite.token }).expect(202)).body
        .challenge_id as string;
      const first = await codeFor(email);
      await backdateSends(challengeId);

      const draws = jest.spyOn(crypto, 'randomInt').mockImplementationOnce(() => Number(first));
      try {
        await resend(challengeId).expect(202);
        expect(draws).toHaveBeenCalled();
      } finally {
        draws.mockRestore();
      }
      const second = await codeFor(email);
      expect(second).not.toBe(first);
      expect((await verify(challengeId, first).expect(400)).body.code).toBe('code_invalid');
      await verify(challengeId, second).expect(201);
    });

    it('says how long a code sent late in its sign-up really works, in its answer and its email', async () => {
      const email = unique('late-resend');
      const { challengeId } = await pending(email);
      await codeFor(email);
      await db.query(`UPDATE email_challenges SET created_at = now() - interval '25 minutes' WHERE id = $1`, [
        challengeId,
      ]);
      await backdateSends(challengeId);
      const again = await resend(challengeId).expect(202);
      expect(again.body.expires_in).toBeGreaterThan(290);
      expect(again.body.expires_in).toBeLessThan(300);
      const mail = await catcher.to(email, CODE_SUBJECT);
      expect(mail.text).toContain('The code works for 4 minutes.');
      const { rows } = await db.query<{ left: number }>(
        `SELECT floor(extract(epoch FROM expires_at - now()))::int AS left FROM email_challenges WHERE id = $1`,
        [challengeId],
      );
      expect(rows[0]!.left).toBeLessThanOrEqual(again.body.expires_in as number);
      await verify(challengeId, codeIn(mail)).expect(201);
    });

    it('opens one account for two verifies of the right code at once, the second told its code is spent', async () => {
      const email = unique('twice');
      const { challengeId } = await pending(email);
      const code = await codeFor(email);
      const holder = new Client({ connectionString: databaseUrl });
      await holder.connect();
      try {
        await holder.query('SELECT pg_advisory_lock(7302, 0)');
        const answers = [verify(challengeId, code), verify(challengeId, code)].map((sent) =>
          sent.then((res) => ({ status: res.status, code: res.body.code as unknown })),
        );
        await lockWaiters(2);
        await holder.query('SELECT pg_advisory_unlock(7302, 0)');
        const settled = (await Promise.all(answers)).sort((a, b) => a.status - b.status);
        expect(settled).toEqual([
          { status: 201, code: undefined },
          { status: 400, code: 'code_expired' },
        ]);
      } finally {
        await holder.end();
      }
      expect(await count(`SELECT 1 FROM users WHERE email = $1`, [email])).toBe(1);
    });

    it('makes no account and sends no new code when the invite is revoked while the code is out, and answers email_taken once another account took the address meanwhile', async () => {
      const revoked = unique('revoked');
      const first = await pending(revoked);
      const code = await codeFor(revoked);
      await http()
        .delete(`/api/orgs/${first.invite.orgId}/invites/${first.invite.id}`)
        .set('Authorization', `Bearer ${owner.session}`)
        .expect(200);
      await backdateSends(first.challengeId);
      const mailed = catcher.messages.length;
      expect((await resend(first.challengeId).expect(403)).body.code).toBe('signup_closed');
      expect((await verify(first.challengeId, code).expect(403)).body.code).toBe('signup_closed');
      await pause(200);
      expect(catcher.messages.length).toBe(mailed);
      expect(await count(`SELECT 1 FROM users WHERE email = $1`, [revoked])).toBe(0);
      expect((await challengesOf(revoked)).rows[0]).toMatchObject({ consumed: false });

      const raced = unique('raced');
      const second = await pending(raced);
      const racedCode = await codeFor(raced);
      await db.query(
        `INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 'Raced', true, now(), now())`,
        [raced],
      );
      expect((await verify(second.challengeId, racedCode).expect(409)).body.code).toBe('email_taken');
      expect(await count(`SELECT 1 FROM users WHERE email = $1`, [raced])).toBe(1);
    });

    it('refuses a sign-up through an invite to another address, or one an earlier version made into a personal workspace, as signup_closed, sending nothing and writing no challenge', async () => {
      const intended = unique('intended');
      const other = unique('other');
      const misdirected = await inviteTo(intended);
      const personal = (
        await db.query<{ id: string }>(`SELECT id FROM organizations WHERE personal_owner_id = $1`, [
          owner.id,
        ])
      ).rows[0]!.id;
      const personalInvitee = unique('personal');
      const token = randomBytes(24).toString('hex');
      await db.query(
        `INSERT INTO org_invites (id, org_id, email, role, token, created_by, created_at, expires_at)
         VALUES (gen_random_uuid(), $1, $2, 'member', $3, $4, now(), now() + interval '14 days')`,
        [personal, personalInvitee, token, owner.id],
      );
      const before = catcher.messages.length;

      for (const [email, invite] of [
        [other, misdirected.token],
        [personalInvitee, token],
        [unique('nobody'), 'no-such-invite'],
      ] as const) {
        const res = await register({ email, invite_token: invite }).expect(403);
        expect(res.body.code).toBe('signup_closed');
        expect(await count(`SELECT 1 FROM email_challenges WHERE email = $1`, [email])).toBe(0);
      }
      expect((await register({ email: unique('uninvited') }).expect(403)).body.code).toBe('signup_closed');
      await pause(200);
      expect(catcher.messages.length).toBe(before);
    });

    it("charges an invite never emailed one of its inviter's daily invite emails when a sign-up through it is first emailed, and past them sends nothing, the same for an address with an account", async () => {
      const inviter = await insertAccount(db, 'capped-inviter', SECRET_KEY);
      const taken = await insertAccount(db, 'capped-held', SECRET_KEY);
      const fresh = unique('capped-fresh');
      const early = unique('capped-early');
      const emailedInvite = await inviteTo(early, inviter);
      await db.query(
        `INSERT INTO domain_events (id, org_id, actor_type, type, subject_type, subject_id, payload, created_at)
         SELECT gen_random_uuid(), NULL, 'system', $1, 'org_invite', gen_random_uuid()::text,
                json_build_object('org_id', 'elsewhere', 'admission_root', $2::text),
                CASE WHEN n = 1 THEN now() - interval '23 hours' ELSE now() - interval '1 hour' END
           FROM generate_series(1, $3::int - 1) AS n`,
        [INVITE_EMAILED_EVENT, inviter.id, INVITES_MAILED_PER_ROOT_PER_DAY],
      );
      const [heldInvite, freshInvite] = [
        await inviteTo(taken.email, inviter),
        await inviteTo(fresh, inviter),
      ];
      const grants = async (inviteId: string): Promise<number> =>
        count(`SELECT 1 FROM domain_events WHERE type = $1 AND subject_id = $2`, [
          INVITE_EMAILED_EVENT,
          inviteId,
        ]);
      expect([await grants(heldInvite.id), await grants(freshInvite.id)]).toEqual([0, 0]);

      await register({ email: early, invite_token: emailedInvite.token }).expect(202);
      await catcher.to(early, CODE_SUBJECT);
      expect(await grants(emailedInvite.id)).toBe(1);

      const askedAt = Date.now();
      const [heldRefused, freshRefused] = [
        await register({ email: taken.email, invite_token: heldInvite.token }),
        await register({ email: fresh, invite_token: freshInvite.token }),
      ];
      const apartS = Math.ceil((Date.now() - askedAt) / 1000);
      // Each refusal counts down to the same moment from when it was asked, so only the time between them may tell them apart.
      const waitOf = (res: request.Response) => {
        const shape = shapeOf(res);
        return { ...shape, body: shape.body.replace(/"retry_after_s":\d+/, '"retry_after_s":<s>') };
      };
      expect(waitOf(heldRefused)).toEqual(waitOf(freshRefused));
      expect(
        Math.abs(Number(heldRefused.body.retry_after_s) - Number(freshRefused.body.retry_after_s)),
      ).toBeLessThanOrEqual(apartS);
      expect(freshRefused.body.code).toBe('too_many_codes');
      expect(Number(freshRefused.headers['retry-after'])).toBeGreaterThan(3500);
      expect(Number(freshRefused.headers['retry-after'])).toBeLessThanOrEqual(3600);
      expect(
        await count(`SELECT 1 FROM email_challenges WHERE email IN ($1, $2)`, [taken.email, fresh]),
      ).toBe(0);

      await db.query(
        `UPDATE domain_events SET created_at = now() - interval '25 hours'
          WHERE type = $1 AND payload ->> 'admission_root' = $2 AND created_at < now() - interval '22 hours'`,
        [INVITE_EMAILED_EVENT, inviter.id],
      );
      const opened = await register({ email: fresh, invite_token: freshInvite.token }).expect(202);
      expect(await grants(freshInvite.id)).toBe(1);
      expect(
        (await register({ email: taken.email, invite_token: heldInvite.token }).expect(429)).body.code,
      ).toBe('too_many_codes');
      await backdateSends(opened.body.challenge_id as string);
      await resend(opened.body.challenge_id as string).expect(202);
      expect(await grants(freshInvite.id)).toBe(1);
      await pause(200);
      expect(
        catcher.messages
          .filter((mail) => mail.to.includes(taken.email) || mail.to.includes(fresh))
          .map((m) => m.subject),
      ).toEqual([CODE_SUBJECT, CODE_SUBJECT]);
    });

    it('refuses an address mail cannot be sent to, or a second name for one mailbox, as email_invalid before anything is written, at sign-up and at the invite', async () => {
      const invite = await inviteTo(unique('literal'));
      const local = `spelled-${randomBytes(4).toString('hex')}`;
      const refused = [
        'josé@e2e.local',
        'lee@host',
        'two@@e2e.local',
        'kim@e2e.l',
        `${'a'.repeat(330)}@e2e.local`,
        ...['sp\u00adell', 'sp\u200bell', 'spell\ufe0f', 'sp\u034fell', '\u{1d42c}pell', '\uff53pell'].map(
          (domain) => `${local}@${domain}.example`,
        ),
        `${local}@bu\u0308cher.example`,
        `${local}@spell\u3002example`,
      ];
      for (const email of refused) {
        const signUp = await register({ email, invite_token: invite.token });
        expect([email, signUp.status, signUp.body.code]).toEqual([email, 400, 'email_invalid']);
        const invited = await http()
          .post(`/api/orgs/${invite.orgId}/invites`)
          .set('Authorization', `Bearer ${owner.session}`)
          .send({ email, role: 'member' });
        expect([email, invited.status, invited.body.code]).toEqual([email, 400, 'email_invalid']);
      }
      expect(
        await count(`SELECT 1 FROM email_challenges WHERE email LIKE ANY ($1)`, [
          ['jos%', 'lee@%', 'kim@%', `${local}@%`],
        ]),
      ).toBe(0);
      expect(await count(`SELECT 1 FROM org_invites WHERE org_id = $1`, [invite.orgId])).toBe(1);
    });

    it('holds an address with a non-ASCII domain with that domain in Unicode, so its invite admits it and it signs in as typed, and emails its code to the ASCII form UTS-46 maps that domain to', async () => {
      const local = `idn-${randomBytes(4).toString('hex')}`;
      const email = `${local}@bücher.example`;
      const invite = await inviteTo(email);
      const res = await register({ email: `${local}@BÜCHER.example`, invite_token: invite.token }).expect(
        202,
      );
      const mail = await catcher.to(email, CODE_SUBJECT);
      expect(mail.headers.get('to')).toBe(`${local}@xn--bcher-kva.example`);
      const code = codeIn(mail);
      const opened = await verify(res.body.challenge_id as string, code).expect(201);
      expect(opened.body.user.email).toBe(email);
      await http().post('/api/auth/local/login').send({ email, password: PASSWORD }).expect(200);

      const sigma = `sig-${randomBytes(4).toString('hex')}`;
      const greek = await inviteTo(`${sigma}@ΟΔΟΣ-1.test`);
      expect(await db.query(`SELECT email FROM org_invites WHERE id = $1`, [greek.id])).toMatchObject({
        rows: [{ email: `${sigma}@οδοσ-1.test` }],
      });
      await register({ email: `${sigma}@ΟΔΟΣ-1.test`, invite_token: greek.token }).expect(202);
      const greekMail = await catcher.to(`${sigma}@οδοσ-1.test`, CODE_SUBJECT);
      expect(greekMail.headers.get('to')).toBe(`${sigma}@xn---1-k9b7bby.test`);
    });

    it('holds both spellings of a domain as one mailbox: one account, one budget of codes, one pending invite', async () => {
      const local = `one-box-${randomBytes(4).toString('hex')}`;
      const unicode = `${local}@bücher.example`;
      const ascii = `${local}@xn--bcher-kva.example`;
      const first = await pending(unicode);
      await verify(first.challengeId, await codeFor(unicode)).expect(201);

      const second = await inviteTo(ascii);
      const held = await register({ email: ascii, invite_token: second.token }).expect(202);
      const notice = await catcher.to(unicode, ACCOUNT_EXISTS_SUBJECT);
      expect(notice.headers.get('to')).toBe(ascii);
      expect(notice.text).toContain('Sign in with your password.');
      expect((await challengesOf(unicode)).rows).toEqual([
        expect.objectContaining({ consumed: true }),
        expect.objectContaining({ id: held.body.challenge_id, code_hash: null, hashed_password: null }),
      ]);

      await register({ email: ascii, invite_token: (await inviteTo(ascii)).token }).expect(202);
      const spent = await register({ email: unicode, invite_token: (await inviteTo(unicode)).token }).expect(
        429,
      );
      expect(spent.body.code).toBe('too_many_codes');
      expect(Number(spent.headers['retry-after'])).toBeGreaterThan(3500);
      const { rows } = await db.query<{ sends: number }>(
        `SELECT sum(sends)::int AS sends FROM email_challenges WHERE mailbox = $1`,
        [ascii],
      );
      expect(rows[0]!.sends).toBe(3);
      expect(await count(`SELECT 1 FROM users WHERE lower(email) IN ($1, $2)`, [unicode, ascii])).toBe(1);

      const doubled = await http()
        .post(`/api/orgs/${second.orgId}/invites`)
        .set('Authorization', `Bearer ${owner.session}`)
        .send({ email: unicode, role: 'member' });
      expect([doubled.status, doubled.body.detail]).toEqual([
        409,
        'An invite for this email is already pending',
      ]);
    });

    it('lets an address sign in and join under either spelling of its domain: the way in an account-exists email gives works from a browser sending the other spelling, and an invite under one spelling admits a sign-up under the other', async () => {
      const box = (label: string) => {
        const local = `${label}-${randomBytes(4).toString('hex')}`;
        return { unicode: `${local}@bücher.example`, ascii: `${local}@xn--bcher-kva.example` };
      };
      const held = box('either');
      const first = await pending(held.unicode);
      await verify(first.challengeId, await codeFor(held.unicode)).expect(201);

      const invite = await inviteTo(held.ascii);
      expect(await db.query(`SELECT email FROM org_invites WHERE id = $1`, [invite.id])).toMatchObject({
        rows: [{ email: held.unicode }],
      });
      await register({ email: held.ascii, invite_token: invite.token }).expect(202);
      const notice = await catcher.to(held.unicode, ACCOUNT_EXISTS_SUBJECT);
      expect(notice.text).toContain(`${FRONTEND_URL}/login?redirect_url=%2Fjoin%2F${invite.token}`);
      const signedIn = await http()
        .post('/api/auth/local/login')
        .send({ email: held.ascii, password: PASSWORD })
        .expect(200);
      expect(signedIn.body.user.email).toBe(held.unicode);
      const joined = await http()
        .post(`/api/orgs/invites/${invite.token}/accept`)
        .set('Authorization', `Bearer ${signedIn.body.token as string}`)
        .expect(200);
      expect(joined.body.org_id).toBe(invite.orgId);
      await http()
        .post('/api/auth/local/login')
        .send({ email: held.unicode, password: PASSWORD })
        .expect(200);

      for (const [invited, typed] of [
        ['unicode', 'ascii'],
        ['ascii', 'unicode'],
      ] as const) {
        const other = box(`across-${invited}`);
        const across = await inviteTo(other[invited]);
        const signUp = await register({ email: other[typed], invite_token: across.token }).expect(202);
        const opened = await verify(signUp.body.challenge_id as string, await codeFor(other.unicode)).expect(
          201,
        );
        expect([opened.body.user.email, opened.body.joined_org_id]).toEqual([other.unicode, across.orgId]);
      }
    });

    it('holds an address whose domain UTS-46 leaves in capitals with that domain in ASCII, so lowercasing changes nothing: an invite to it admits a sign-up under any spelling, a second one is pending already, and it signs in under every spelling', async () => {
      const local = `cher-${randomBytes(4).toString('hex')}`;
      const ascii = `${local}@xn--f9dt7l.test`;
      const capitals = `${local}@ᏣᎳᎩ.test`;
      const small = `${local}@ꮳꮃꭹ.test`;
      const invite = await inviteTo(capitals);
      expect(await db.query(`SELECT email FROM org_invites WHERE id = $1`, [invite.id])).toMatchObject({
        rows: [{ email: ascii }],
      });
      const doubled = await http()
        .post(`/api/orgs/${invite.orgId}/invites`)
        .set('Authorization', `Bearer ${owner.session}`)
        .send({ email: small, role: 'member' });
      expect([doubled.status, doubled.body.detail]).toEqual([
        409,
        'An invite for this email is already pending',
      ]);

      const signUp = await register({ email: small, invite_token: invite.token }).expect(202);
      const mail = await catcher.to(capitals, CODE_SUBJECT);
      expect(mail.headers.get('to')).toBe(ascii);
      const opened = await verify(signUp.body.challenge_id as string, codeIn(mail)).expect(201);
      expect([opened.body.user.email, opened.body.joined_org_id]).toEqual([ascii, invite.orgId]);
      for (const email of [ascii, capitals, small, `${local}@XN--F9DT7L.test`]) {
        const signedIn = await http().post('/api/auth/local/login').send({ email, password: PASSWORD });
        expect([email, signedIn.status, signedIn.body.user?.id]).toEqual([email, 200, opened.body.user.id]);
      }
    });

    it('takes a challenge id in any letter case, on a verify and on a resend', async () => {
      const typed = unique('upper-verify');
      const one = await pending(typed);
      await verify(one.challengeId.toUpperCase(), await codeFor(typed)).expect(201);

      const resent = unique('upper-resend');
      const two = await pending(resent);
      await codeFor(resent);
      await backdateSends(two.challengeId);
      const again = await resend(two.challengeId.toUpperCase()).expect(202);
      expect(again.body.challenge_id).toBe(two.challengeId);
      await verify(two.challengeId, await codeFor(resent)).expect(201);
    });

    it('says, once a sign-up can take no more guesses or codes, when its mailbox may be sent a code again', async () => {
      const email = unique('spent-out');
      const { challengeId } = await pending(email);
      const code = await codeFor(email);
      await db.query(
        `INSERT INTO email_challenges (id, purpose, email, mailbox, requester, sent_at, expires_at, created_at, consumed_at)
         VALUES (gen_random_uuid(), 'sign_up', $1, $1, $2, array_fill(now() - interval '20 minutes', ARRAY[2]), now(),
                 now() - interval '20 minutes', now() - interval '20 minutes')`,
        [email, THIS_NETWORK],
      );
      const comesBack = (body: Record<string, unknown>) => {
        expect(body.retry_after_s).toBeGreaterThan(39 * 60);
        expect(body.retry_after_s).toBeLessThanOrEqual(40 * 60);
      };
      for (let left = 4; left >= 1; left--) {
        const res = await verify(challengeId, wrong(code)).expect(400);
        expect(res.body).toEqual({
          detail: "That code isn't right.",
          code: 'code_invalid',
          attempts_left: left,
        });
      }
      const last = await verify(challengeId, wrong(code)).expect(400);
      expect(last.body).toMatchObject({ code: 'code_invalid', attempts_left: 0 });
      comesBack(last.body as Record<string, unknown>);
      expect(last.headers['retry-after']).toBeUndefined();
      const expired = await verify(challengeId, code).expect(400);
      expect(expired.body.code).toBe('code_expired');
      comesBack(expired.body as Record<string, unknown>);
      const lapsed = await resend(challengeId).expect(400);
      expect(lapsed.body.code).toBe('code_expired');
      comesBack(lapsed.body as Record<string, unknown>);
    });

    it('emails a code only once the transaction that owes it commits, on a sign-up and on a resend', async () => {
      const email = `parked-${randomBytes(4).toString('hex')}@e2e.local`;
      const invite = await inviteTo(email);
      const sent = () =>
        catcher.messages.filter((mail) => mail.to.includes(email) && mail.subject === CODE_SUBJECT);
      const holder = new Client({ connectionString: databaseUrl });
      await holder.connect();
      await db.query(
        `CREATE FUNCTION e2e_park_commit() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN PERFORM pg_advisory_xact_lock(424242, 1); RETURN NULL; END $$`,
      );
      await db.query(
        `CREATE CONSTRAINT TRIGGER e2e_park_commit AFTER INSERT OR UPDATE ON email_challenges
           DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.email LIKE 'parked-%')
           EXECUTE FUNCTION e2e_park_commit()`,
      );
      const parkedAtCommit = async (send: () => request.Test): Promise<request.Response> => {
        await holder.query('SELECT pg_advisory_lock(424242, 1)');
        const answer = send().then((res) => res);
        await lockWaiters(1);
        await pause(300);
        const before = sent().length;
        await holder.query('SELECT pg_advisory_unlock(424242, 1)');
        const res = await answer;
        expect(res.status).toBe(202);
        await catcher.to(email, CODE_SUBJECT);
        expect(sent().length).toBe(before + 1);
        return res;
      };
      try {
        const pendingRes = await parkedAtCommit(() => register({ email, invite_token: invite.token }));
        expect(sent()).toHaveLength(1);
        await backdateSends(pendingRes.body.challenge_id as string);
        await parkedAtCommit(() => resend(pendingRes.body.challenge_id as string));
        expect(sent()).toHaveLength(2);
      } finally {
        await db.query(`DROP TRIGGER e2e_park_commit ON email_challenges`);
        await db.query(`DROP FUNCTION e2e_park_commit()`);
        await holder.end();
      }
    });

    describe('one address’s codes from one network, counted exactly', () => {
      /** Holds `email_challenges` in SHARE mode while `sends` run, so each parks at its write, then lets them all go. */
      const atOnce = async (sends: Array<() => request.Test>): Promise<request.Response[]> => {
        const holder = new Client({ connectionString: databaseUrl });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('LOCK TABLE email_challenges IN SHARE MODE');
          const answers = sends.map(async (send) => send());
          await lockWaiters(sends.length);
          await holder.query('COMMIT');
          return await Promise.all(answers);
        } finally {
          await holder.end();
        }
      };

      it('takes exactly the last guess an address has left today from a network when two of its challenges are guessed at once', async () => {
        const email = unique('last-guess');
        const [one, two] = [await pending(email), await pending(email)];
        await db.query(
          `INSERT INTO email_challenges (id, purpose, email, mailbox, requester, guessed_at, expires_at, created_at, consumed_at)
           VALUES (gen_random_uuid(), 'sign_up', $1, $1, $2, ARRAY[now() - interval '2 hours'], now(),
                   now() - interval '2 hours', now() - interval '2 hours')`,
          [email, THIS_NETWORK],
        );
        await db.query(
          `UPDATE email_challenges SET guessed_at = array_fill(now(), ARRAY[4]) WHERE id IN ($1, $2)`,
          [one.challengeId, two.challengeId],
        );

        const guess = wrong(await codeFor(email), await codeFor(email));
        const answers = await atOnce([
          () => verify(one.challengeId, guess),
          () => verify(two.challengeId, guess),
        ]);
        expect(answers.map((res) => res.body.code as string).sort()).toEqual([
          'code_expired',
          'code_invalid',
        ]);
        expect(answers.find((res) => res.body.code === 'code_invalid')?.body.attempts_left).toBe(0);
        const { rows } = await db.query<{ total: number }>(
          `SELECT sum(attempts)::int AS total FROM email_challenges WHERE email = $1`,
          [email],
        );
        expect(rows[0]!.total).toBe(10);
      });

      it('sends exactly the last code an address has left this hour from a network when a resend and a new sign-up ask at once', async () => {
        const email = unique('last-send');
        const { challengeId } = await pending(email);
        await db.query(
          `UPDATE email_challenges SET sent_at = array_fill(now() - interval '31 seconds', ARRAY[2]) WHERE id = $1`,
          [challengeId],
        );
        const invite = await inviteTo(email);

        const answers = await atOnce([
          () => resend(challengeId),
          () => register({ email, invite_token: invite.token }),
        ]);
        expect(answers.map((res) => res.status).sort()).toEqual([202, 429]);
        expect(answers.find((res) => res.status === 429)?.body.code).toBe('too_many_codes');
        const { rows } = await db.query<{ total: number }>(
          `SELECT sum(sends)::int AS total FROM email_challenges WHERE email = $1`,
          [email],
        );
        expect(rows[0]!.total).toBe(3);
      });

      it('grants exactly the last invite email an inviter has left today when a sign-up through its unemailed invite and a new invite ask at once', async () => {
        const inviter = await insertAccount(db, 'racing-inviter', SECRET_KEY);
        const email = unique('racing-sign-up');
        await db.query(
          `INSERT INTO domain_events (id, org_id, actor_type, type, subject_type, subject_id, payload, created_at)
           SELECT gen_random_uuid(), NULL, 'system', $1, 'org_invite', gen_random_uuid()::text,
                  json_build_object('org_id', 'elsewhere', 'admission_root', $2::text),
                  CASE WHEN n = 1 THEN now() - interval '23 hours' ELSE now() - interval '1 hour' END
             FROM generate_series(1, $3::int) AS n`,
          [INVITE_EMAILED_EVENT, inviter.id, INVITES_MAILED_PER_ROOT_PER_DAY],
        );
        const unemailed = await inviteTo(email, inviter);
        await db.query(
          `UPDATE domain_events SET created_at = now() - interval '25 hours'
            WHERE type = $1 AND payload ->> 'admission_root' = $2 AND created_at < now() - interval '22 hours'`,
          [INVITE_EMAILED_EVENT, inviter.id],
        );
        const otherOrg = await orgOf(inviter.session, 'Racing invites');

        const holder = new Client({ connectionString: databaseUrl });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('LOCK TABLE email_challenges IN SHARE MODE');
          const signUp = register({ email, invite_token: unemailed.token }).then((res) => res);
          await lockWaiters(1);
          const invited = http()
            .post(`/api/orgs/${otherOrg}/invites`)
            .set('Authorization', `Bearer ${inviter.session}`)
            .send({ email: unique('racing-invitee'), role: 'member' })
            .then((res) => res);
          await lockWaiters(2);
          await holder.query('COMMIT');
          const [signedUp, created] = await Promise.all([signUp, invited]);
          expect([signedUp.status, created.status, created.body.emailed]).toEqual([202, 201, false]);
        } finally {
          await holder.end();
        }
        const { rows } = await db.query<{ total: number }>(
          `SELECT count(*)::int AS total FROM domain_events
            WHERE type = $1 AND payload ->> 'admission_root' = $2 AND created_at > now() - interval '1 day'`,
          [INVITE_EMAILED_EVENT, inviter.id],
        );
        expect(rows[0]!.total).toBe(INVITES_MAILED_PER_ROOT_PER_DAY);
      });

      it.each(['a new sign-up', 'a resend'] as const)(
        "sends no code to %s while the mailbox's last guess today is being counted, under either spelling of its domain",
        async (asking) => {
          const local = `last-guess-${randomBytes(4).toString('hex')}`;
          const unicode = `${local}@bücher.example`;
          const ascii = `${local}@xn--bcher-kva.example`;
          const guessed = await pending(unicode);
          const code = await codeFor(unicode);
          const other = asking === 'a resend' ? await pending(ascii) : null;
          if (other) await backdateSends(other.challengeId);
          const invite = await inviteTo(ascii);
          await db.query(
            `INSERT INTO email_challenges (id, purpose, email, mailbox, requester, sent_at, guessed_at, expires_at, created_at, consumed_at)
             VALUES (gen_random_uuid(), 'sign_up', $1, $1, $2, ARRAY[now() - interval '2 hours'],
                     array_fill(now() - interval '1 hour', ARRAY[6]), now(), now() - interval '2 hours', now() - interval '1 hour')`,
            [ascii, THIS_NETWORK],
          );
          await db.query(
            `UPDATE email_challenges SET guessed_at = array_fill(now(), ARRAY[3]) WHERE id = $1`,
            [guessed.challengeId],
          );
          const sendsBefore = async (): Promise<number> =>
            Number(
              (await db.query(`SELECT sum(sends) AS n FROM email_challenges WHERE mailbox = $1`, [ascii]))
                .rows[0].n,
            );
          const before = await sendsBefore();

          const holder = new Client({ connectionString: databaseUrl });
          await holder.connect();
          try {
            await holder.query('BEGIN');
            await holder.query('LOCK TABLE email_challenges IN SHARE MODE');
            const guess = verify(guessed.challengeId, wrong(code)).then((res) => res);
            await lockWaiters(1);
            const asked = (
              other ? resend(other.challengeId) : register({ email: ascii, invite_token: invite.token })
            ).then((res) => res);
            await lockWaiters(2);
            await holder.query('COMMIT');
            const [judged, answered] = await Promise.all([guess, asked]);
            expect(judged.body).toMatchObject({ code: 'code_invalid', attempts_left: 0 });
            expect([answered.status, answered.body.code]).toEqual([429, 'too_many_codes']);
            expect(Number(answered.headers['retry-after'])).toBeGreaterThan(22 * 3600);
          } finally {
            await holder.end();
          }
          expect(await sendsBefore()).toBe(before);
        },
      );

      it("grants exactly the last invite email an organization has left today when a sign-up through one inviter's unemailed invite and another inviter's new invite ask at once", async () => {
        const [first, second] = [
          await insertAccount(db, 'org-inviter', SECRET_KEY),
          await insertAccount(db, 'org-co-inviter', SECRET_KEY),
        ];
        const orgId = await orgOf(first.session, 'Shared invites');
        await db.query(
          `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'admin', now())`,
          [orgId, second.id],
        );
        await db.query(
          `INSERT INTO domain_events (id, org_id, actor_type, type, subject_type, subject_id, payload, created_at)
           SELECT gen_random_uuid(), NULL, 'system', $1, 'org_invite', gen_random_uuid()::text,
                  json_build_object('org_id', $2::text, 'admission_root', 'elsewhere'),
                  CASE WHEN n = 1 THEN now() - interval '23 hours' ELSE now() - interval '1 hour' END
             FROM generate_series(1, $3::int) AS n`,
          [INVITE_EMAILED_EVENT, orgId, INVITES_MAILED_PER_ORG_PER_DAY],
        );
        const inviteAs = (by: Account, email: string) =>
          http()
            .post(`/api/orgs/${orgId}/invites`)
            .set('Authorization', `Bearer ${by.session}`)
            .send({ email, role: 'member' });
        const email = unique('org-racing-sign-up');
        const unemailed = await inviteAs(second, email).expect(201);
        expect(unemailed.body.emailed).toBe(false);
        await db.query(
          `UPDATE domain_events SET created_at = now() - interval '25 hours'
            WHERE type = $1 AND payload ->> 'org_id' = $2 AND created_at < now() - interval '22 hours'`,
          [INVITE_EMAILED_EVENT, orgId],
        );

        const holder = new Client({ connectionString: databaseUrl });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('LOCK TABLE email_challenges IN SHARE MODE');
          const signUp = register({ email, invite_token: unemailed.body.token as string }).then((res) => res);
          await lockWaiters(1);
          const invited = inviteAs(first, unique('org-racing-invitee')).then((res) => res);
          await lockWaiters(2, { until: invited });
          await holder.query('COMMIT');
          const [signedUp, created] = await Promise.all([signUp, invited]);
          expect([signedUp.status, created.status, created.body.emailed]).toEqual([202, 201, false]);
        } finally {
          await holder.end();
        }
        const { rows } = await db.query<{ total: number }>(
          `SELECT count(*)::int AS total FROM domain_events
            WHERE type = $1 AND payload ->> 'org_id' = $2 AND created_at > now() - interval '1 day'`,
          [INVITE_EMAILED_EVENT, orgId],
        );
        expect(rows[0]!.total).toBe(INVITES_MAILED_PER_ORG_PER_DAY);
      });

      it("refuses a new sign-up past an address's sends this hour or today, or its guesses today, from a network, saying when to come back, the same for an address with an account", async () => {
        const taken: Account = await insertAccount(db, 'budget-taken', SECRET_KEY);
        const spend = (email: string, rows: { sends: number; attempts: number; ago: string }) =>
          db.query(
            `INSERT INTO email_challenges (id, purpose, email, mailbox, requester, sent_at, guessed_at, expires_at, created_at)
             VALUES (gen_random_uuid(), 'sign_up', $1, $1, $5, array_fill(now() - $4::interval, ARRAY[$2::int]),
                     array_fill(now() - $4::interval, ARRAY[$3::int]), now(), now() - $4::interval)`,
            [email, rows.sends, rows.attempts, rows.ago, THIS_NETWORK],
          );
        const refusedFor = async (email: string): Promise<{ code: unknown; wait: number }> => {
          const invite = await inviteTo(email);
          const res = await register({ email, invite_token: invite.token }).expect(429);
          return { code: res.body.code, wait: Number(res.headers['retry-after']) };
        };

        const hourly = unique('hourly');
        await spend(hourly, { sends: 3, attempts: 0, ago: '10 minutes' });
        const hour = await refusedFor(hourly);
        expect(hour.code).toBe('too_many_codes');
        expect(hour.wait).toBeGreaterThan(49 * 60);
        expect(hour.wait).toBeLessThanOrEqual(50 * 60);

        await spend(taken.email, { sends: 10, attempts: 0, ago: '2 hours' });
        const daily = await refusedFor(taken.email);
        expect(daily.code).toBe('too_many_codes');
        expect(daily.wait).toBeGreaterThan(21 * 3600);
        expect(daily.wait).toBeLessThanOrEqual(22 * 3600);

        const guessedOut = unique('guessed-out');
        await spend(guessedOut, { sends: 1, attempts: 10, ago: '3 hours' });
        expect((await refusedFor(guessedOut)).code).toBe('too_many_codes');
        const sent = catcher.messages.filter((mail) =>
          [CODE_SUBJECT, ACCOUNT_EXISTS_SUBJECT].includes(mail.subject),
        );
        expect(
          sent.flatMap((mail) => mail.to).filter((to) => [hourly, taken.email, guessedOut].includes(to)),
        ).toEqual([]);
      });

      it('counts each send and each guess from when it was made, so a sign-up begun over an hour or a day ago still spends its address’s budget from its network', async () => {
        const email = unique('late-sends');
        await db.query(
          `INSERT INTO email_challenges (id, purpose, email, mailbox, requester, sent_at, expires_at, created_at, consumed_at)
           VALUES (gen_random_uuid(), 'sign_up', $1, $1, $2,
                   ARRAY[now() - interval '61 minutes', now() - interval '31 minutes', now() - interval '30 minutes 30 seconds'],
                   now() - interval '21 minutes', now() - interval '61 minutes', now() - interval '21 minutes')`,
          [email, THIS_NETWORK],
        );
        const { challengeId } = await pending(email);
        await backdateSends(challengeId);
        const refused = await resend(challengeId).expect(429);
        expect(refused.body.code).toBe('too_many_codes');
        expect(Number(refused.headers['retry-after'])).toBeGreaterThan(28 * 60);
        expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(29 * 60);

        const guessed = unique('late-guesses');
        await db.query(
          `INSERT INTO email_challenges (id, purpose, email, mailbox, requester, guessed_at, expires_at, created_at)
           VALUES (gen_random_uuid(), 'sign_up', $1, $1, $2, array_fill(now() - interval '23 hours 50 minutes', ARRAY[10]),
                   now() - interval '23 hours 40 minutes', now() - interval '24 hours 10 minutes')`,
          [guessed, THIS_NETWORK],
        );
        const invite = await inviteTo(guessed);
        const late = await register({ email: guessed, invite_token: invite.token }).expect(429);
        expect(late.body.code).toBe('too_many_codes');
        expect(Number(late.headers['retry-after'])).toBeGreaterThan(9 * 60);
        expect(Number(late.headers['retry-after'])).toBeLessThanOrEqual(10 * 60);

        const lastGuess = unique('last-late-guess');
        await db.query(
          `INSERT INTO email_challenges (id, purpose, email, mailbox, requester, guessed_at, expires_at, created_at)
           VALUES (gen_random_uuid(), 'sign_up', $1, $1, $2, array_fill(now() - interval '23 hours 50 minutes', ARRAY[9]),
                   now() - interval '23 hours 40 minutes', now() - interval '24 hours 10 minutes')`,
          [lastGuess, THIS_NETWORK],
        );
        const open = await pending(lastGuess);
        const missed = await verify(open.challengeId, wrong(await codeFor(lastGuess))).expect(400);
        expect(missed.body).toMatchObject({ code: 'code_invalid', attempts_left: 0 });
        expect(missed.body.retry_after_s).toBeGreaterThan(9 * 60);
        expect(missed.body.retry_after_s).toBeLessThanOrEqual(10 * 60);
        expect((await verify(open.challengeId, '000000').expect(400)).body.code).toBe('code_expired');
      });

      it('sweeps a challenge a day past the last send or guess it could take, and an account’s deletion takes every stranger’s challenge at its mailbox, under either spelling of its domain', async () => {
        const kept = unique('kept');
        const swept = unique('swept');
        for (const [email, ago] of [
          [kept, '24 hours 20 minutes'],
          [swept, '24 hours 31 minutes'],
        ]) {
          await db.query(
            `INSERT INTO email_challenges (id, purpose, email, mailbox, expires_at, created_at)
             VALUES (gen_random_uuid(), 'sign_up', $1, $1, now(), now() - $2::interval)`,
            [email, ago],
          );
        }
        await sweepChallenges(app.get(DataSource).manager);
        const left = await db.query(`SELECT email FROM email_challenges WHERE email IN ($1, $2)`, [
          kept,
          swept,
        ]);
        expect(left.rows).toEqual([{ email: kept }]);

        const leaving = await insertAccount(db, 'leaving', SECRET_KEY);
        const invite = await inviteTo(leaving.email);
        await register({ email: leaving.email, invite_token: invite.token }).expect(202);
        await catcher.to(leaving.email, ACCOUNT_EXISTS_SUBJECT);
        await http()
          .post('/api/account/deletion')
          .set('Authorization', `Bearer ${leaving.session}`)
          .send({ confirm_email: leaving.email })
          .expect(202);
        expect(await count(`SELECT 1 FROM email_challenges WHERE email = $1`, [leaving.email])).toBe(0);

        const local = `gone-${randomBytes(4).toString('hex')}`;
        const unicode = `${local}@bücher.example`;
        const ascii = `${local}@xn--bcher-kva.example`;
        const waiting = await pending(ascii);
        const waitingCode = await codeFor(unicode);
        const opening = await pending(unicode);
        const opened = await verify(opening.challengeId, await codeFor(unicode)).expect(201);
        await db.query(
          `INSERT INTO email_challenges (id, purpose, email, mailbox, name, hashed_password, code_hash, expires_at)
           VALUES (gen_random_uuid(), 'sign_up', $1, $1, 'Spelled apart', 'scrypt$x', repeat('0', 64), now() + interval '10 minutes')`,
          [ascii],
        );
        await http()
          .post('/api/account/deletion')
          .set('Authorization', `Bearer ${opened.body.token as string}`)
          .send({ confirm_email: unicode })
          .expect(202);
        expect(await count(`SELECT 1 FROM email_challenges WHERE mailbox = $1`, [ascii])).toBe(0);
        expect((await verify(waiting.challengeId, waitingCode).expect(400)).body.code).toBe('code_expired');
        expect(
          await count(`SELECT 1 FROM users WHERE lower(email) IN ($1, $2) AND deleted_at IS NULL`, [
            unicode,
            ascii,
          ]),
        ).toBe(0);
      });
    });
  });

  describe('on an instance that sends no mail', () => {
    let app: INestApplication;
    let owner: Account;
    const http = () => request(app.getHttpServer());

    beforeAll(async () => {
      app = await bootApp(databaseUrl, {});
      owner = await insertAccount(db, 'no-mail-owner', SECRET_KEY);
    }, 30_000);

    afterAll(async () => {
      await app.close();
    });

    it('opens an account through an invite at once, as before, under the address as typed, tells an address with an account email_taken, and writes no challenge', async () => {
      expect((await http().get('/api/auth/local/status').expect(200)).body.email_delivery).toBe(false);
      const before = await count(`SELECT 1 FROM email_challenges`);
      const orgId = (
        await http()
          .post('/api/orgs')
          .set('Authorization', `Bearer ${owner.session}`)
          .send({ name: 'No mail' })
          .expect(201)
      ).body.id as string;
      const inviteTo = async (email: string): Promise<string> =>
        (
          await http()
            .post(`/api/orgs/${orgId}/invites`)
            .set('Authorization', `Bearer ${owner.session}`)
            .send({ email, role: 'member' })
            .expect(201)
        ).body.token as string;

      const undeliverable = await http()
        .post(`/api/orgs/${orgId}/invites`)
        .set('Authorization', `Bearer ${owner.session}`)
        .send({ email: 'josé@e2e.local', role: 'member' })
        .expect(400);
      expect(undeliverable.body.code).toBe('email_invalid');

      const email = unique('no-code');
      const joined = await http()
        .post('/api/auth/local/register')
        .send({ email, password: PASSWORD, invite_token: await inviteTo(email) })
        .expect(201);
      expect(joined.body).toMatchObject({ token: expect.any(String), joined_org_id: orgId });

      const unicode = `idn-${randomBytes(4).toString('hex')}@bücher.example`;
      const idn = await http()
        .post('/api/auth/local/register')
        .send({ email: unicode, password: PASSWORD, invite_token: await inviteTo(unicode) })
        .expect(201);
      expect(idn.body.user.email).toBe(unicode);
      await http().post('/api/auth/local/login').send({ email: unicode, password: PASSWORD }).expect(200);

      const taken = await insertAccount(db, 'no-mail-taken', SECRET_KEY);
      const refused = await http()
        .post('/api/auth/local/register')
        .send({ email: taken.email, password: PASSWORD, invite_token: await inviteTo(taken.email) })
        .expect(409);
      expect(refused.body.code).toBe('email_taken');
      expect(await count(`SELECT 1 FROM email_challenges`)).toBe(before);
    });

    it('opens an account through an invite vouched, not confirmed, and refuses a second sign-up at its address email_taken', async () => {
      const inviteTo = async (email: string): Promise<string> => {
        const org = await http()
          .post('/api/orgs')
          .set('Authorization', `Bearer ${owner.session}`)
          .send({ name: `For ${email}` })
          .expect(201);
        return (
          await http()
            .post(`/api/orgs/${org.body.id as string}/invites`)
            .set('Authorization', `Bearer ${owner.session}`)
            .send({ email, role: 'member' })
            .expect(201)
        ).body.token as string;
      };
      const email = unique('vouched');
      const opened = await http()
        .post('/api/auth/local/register')
        .send({ email, password: PASSWORD, invite_token: await inviteTo(email) })
        .expect(201);
      const standing = async () =>
        (
          await db.query(`SELECT id, email_verified, email_vouched FROM users WHERE lower(email) = $1`, [
            email,
          ])
        ).rows;
      expect(await standing()).toEqual([
        { id: opened.body.user.id, email_verified: false, email_vouched: true },
      ]);
      await http().post('/api/auth/local/login').send({ email, password: PASSWORD }).expect(200);

      const second = await http()
        .post('/api/auth/local/register')
        .send({ email: email.toUpperCase(), password: `${PASSWORD}-2`, invite_token: await inviteTo(email) })
        .expect(409);
      expect(second.body.code).toBe('email_taken');
      expect(await standing()).toEqual([
        { id: opened.body.user.id, email_verified: false, email_vouched: true },
      ]);
    });
  });
});

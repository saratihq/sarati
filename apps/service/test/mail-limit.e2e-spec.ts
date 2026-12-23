import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';

import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import * as passwords from '../src/auth/local/password';
import { configureApp } from '../src/bootstrap';
import { MAIL_RETRY_DELAYS_MS, MAIL_RETRY_JITTER } from '../src/mail/mail-dispatcher';
import { UNAVAILABLE_PAUSE_MS } from '../src/mail/mail-pause';
import { insertAccount, type Account } from './support/accounts';
import { listenOnLoopback } from './support/listen';
import { breachedPassword } from './support/passwords';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-paused-mail';
const FRONTEND_URL = 'http://127.0.0.1:3999';
const PASSWORD = 'a-long-enough-passphrase';
const NEW_PASSWORD = 'a-new-passphrase-nobody-guessed';
const BOOT_VARS = ['SMTP_HOST', 'SMTP_PORT', 'RESEND_API_KEY', 'RESEND_API_URL', 'EMAIL_FROM'];
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

type Mode = 'accept' | 'daily_limit' | 'monthly_limit' | 'down';

/** A Resend on loopback that accepts, answers its documented daily- or monthly-quota refusal, or fails, refusing any `refused-` recipient's message on its own as Resend's validation does, and keeps every message it was asked to send. */
interface FakeResend {
  url: string;
  mode: Mode;
  posted: Array<{ to: string; key: string }>;
  close: () => Promise<void>;
}

async function startFakeResend(): Promise<FakeResend> {
  const fake: FakeResend = { url: '', mode: 'accept', posted: [], close: () => Promise.resolve() };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { to: string[] };
      const to = body.to[0]!;
      fake.posted.push({ to, key: String(req.headers['idempotency-key']) });
      const answer = (status: number, json: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
      };
      if (to.startsWith('refused-')) {
        answer(422, { statusCode: 422, name: 'validation_error', message: `Invalid \`to\` field: ${to}` });
      } else if (fake.mode === 'monthly_limit') {
        answer(429, {
          statusCode: 429,
          name: 'monthly_quota_exceeded',
          message: 'You have exceeded your monthly email sending quota.',
        });
      } else if (fake.mode === 'daily_limit') {
        answer(429, {
          statusCode: 429,
          name: 'daily_quota_exceeded',
          message: 'You have exceeded your daily email sending quota.',
        });
      } else if (fake.mode === 'down') {
        answer(500, {
          statusCode: 500,
          name: 'internal_server_error',
          message: 'An unexpected error occurred.',
        });
      } else {
        answer(200, { id: `resend-${fake.posted.length}` });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise((resolve) => server.close(() => resolve()));
  return fake;
}

async function bootApp(
  databaseUrl: string,
  resendUrl: string,
  { throttled = false }: { throttled?: boolean } = {},
): Promise<INestApplication> {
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
    RESEND_API_KEY: 're_e2e_fake_key',
    RESEND_API_URL: resendUrl,
    EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
  });
  const testing = Test.createTestingModule({ imports: [AppModule] });
  const moduleRef = await (
    throttled
      ? testing
      : testing.overrideProvider(ThrottlerStorage).useValue({
          increment: () =>
            Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
        })
  ).compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
  configureApp(app);
  await app.init();
  await listenOnLoopback(app);
  return app;
}

/** The answer as the caller sees it, ids and the second it was asked in aside: status, the headers that describe it, and the body byte for byte. */
const shapeOf = (res: request.Response) => ({
  status: res.status,
  type: res.headers['content-type'] as unknown,
  cache: res.headers['cache-control'] as unknown,
  body: res.text.replace(ID, '<id>').replace(/"retry_after_s":\d+/, '"retry_after_s":<s>'),
});

/** Two answers alike as {@link shapeOf} reads them, their waits at most a second apart. */
function expectAlike(one: request.Response, other: request.Response): void {
  expect(shapeOf(one)).toEqual(shapeOf(other));
  expect(
    Math.abs((one.body.retry_after_s as number) - (other.body.retry_after_s as number)),
  ).toBeLessThanOrEqual(1);
}

const unique = (label: string): string => `${label}-${randomBytes(4).toString('hex')}@e2e.local`;

/** Seconds from now until the next midnight UTC, when Resend's daily quota resets. */
function secondsToUtcMidnight(): number {
  const now = new Date();
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.ceil((midnight - now.getTime()) / 1000);
}

/** The first retry's longest wait and a little more: by then a message that is tried again has been. */
const PAST_FIRST_RETRY_MS = MAIL_RETRY_DELAYS_MS[0]! * (1 + MAIL_RETRY_JITTER) + 500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** This instance's mail pause as a code step asks for it. */
async function emailPaused(app: INestApplication): Promise<Record<string, unknown> | null> {
  return (await request(app.getHttpServer()).get('/api/auth/local/email-pause').expect(200)).body
    .email_paused as Record<string, unknown> | null;
}

/** The pause once it begins, asked every 50 ms for at most `withinMs`. */
async function pausedWithin(app: INestApplication, withinMs = 5_000): Promise<Record<string, unknown>> {
  for (const started = Date.now(); Date.now() - started < withinMs; await sleep(50)) {
    const paused = await emailPaused(app);
    if (paused) return paused;
  }
  throw new Error('mail never paused');
}

/** Every line the service logs while `act` runs, each with every value logged on it. */
async function linesLoggedDuring(act: () => Promise<void>): Promise<string[]> {
  const spies = (['log', 'warn', 'error'] as const).map((level) => jest.spyOn(Logger.prototype, level));
  const shown = (value: unknown): string => (typeof value === 'string' ? value : inspect(value));
  try {
    await act();
    return spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(shown).join(' ')));
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** A provider that refuses to send pauses this instance's mail: every code that can't be sent is refused before it begins, alike for every address and charging nothing, the sign-in status says why and for how long, and the log says so once (constitution row 31). */
describe('mail paused by its provider (e2e, isolated DB)', () => {
  let databaseUrl = '';
  let db: Client;
  let fake: FakeResend;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    fake = await startFakeResend();
  });

  afterAll(async () => {
    await fake.close();
    await db.end();
    for (const name of BOOT_VARS) delete process.env[name];
    process.env.DATABASE_URL = ADMIN_URL;
  });

  const challengesTo = async (email: string): Promise<Array<{ purpose: string; sends: number }>> =>
    (
      await db.query<{ purpose: string; sends: number }>(
        `SELECT purpose, sends FROM email_challenges WHERE email = $1 ORDER BY created_at`,
        [email],
      )
    ).rows;
  const postedTo = (email: string) => fake.posted.filter((post) => post.to === email);

  describe("past Resend's daily limit", () => {
    let app: INestApplication;
    let owner: Account;
    const http = () => request(app.getHttpServer());
    const as = (token: string) => ({
      post: (path: string) => http().post(path).set('Authorization', `Bearer ${token}`),
    });
    const register = (email: string, inviteToken: string) =>
      http().post('/api/auth/local/register').send({ email, password: PASSWORD, invite_token: inviteToken });
    const inviteTo = async (email: string): Promise<{ token: string; emailed: boolean }> => {
      const org = await as(owner.session)
        .post('/api/orgs')
        .send({ name: `Org for ${email}` })
        .expect(201);
      const res = await as(owner.session)
        .post(`/api/orgs/${org.body.id as string}/invites`)
        .send({ email, role: 'member' })
        .expect(201);
      return { token: res.body.token as string, emailed: res.body.emailed as boolean };
    };
    const pausedNow = () => pausedWithin(app);

    beforeAll(async () => {
      fake.mode = 'accept';
      app = await bootApp(databaseUrl, fake.url);
      owner = await insertAccount(db, 'limit-owner', SECRET_KEY);
    }, 30_000);

    afterAll(async () => {
      await app.close();
    });

    it('answers the first code past the limit as sent, then refuses every code and says until midnight UTC, alike for every address, charging nothing and logging the limit once', async () => {
      const first = unique('first-past');
      const fresh = unique('fresh');
      const taken = await insertAccount(db, 'limit-taken', SECRET_KEY);
      const [firstInvite, freshInvite, heldInvite] = [
        await inviteTo(first),
        await inviteTo(fresh),
        await inviteTo(taken.email),
      ];
      expect([firstInvite.emailed, freshInvite.emailed, heldInvite.emailed]).toEqual([true, true, true]);
      const changing = await as(owner.session)
        .post('/api/account/email')
        .send({ new_email: unique('moving') })
        .expect(202);
      expect(await emailPaused(app)).toBeNull();

      fake.mode = 'daily_limit';
      const postsAtLimit = fake.posted.length;
      let challengeId = '';
      const lines = await linesLoggedDuring(async () => {
        const answered = await register(first, firstInvite.token).expect(202);
        challengeId = answered.body.challenge_id as string;
        const paused = await pausedNow();
        expect(paused.code).toBe('mail_daily_limit_reached');
        expect(Math.abs((paused.retry_after_s as number) - secondsToUtcMidnight())).toBeLessThanOrEqual(5);
        await sleep(PAST_FIRST_RETRY_MS);
      });
      expect(fake.posted.slice(postsAtLimit)).toEqual([{ to: first, key: `sign_up_code:${challengeId}:1` }]);
      const until = new Date(Date.now() + secondsToUtcMidnight() * 1000);
      until.setUTCHours(0, 0, 0, 0);
      expect(lines.filter((line) => line.includes(challengeId))).toEqual([
        `Could not email sign_up_code ${challengeId}: MailLimitReached: Email could not be sent: Resend's daily limit is reached, so no email is sent until ${until.toISOString()} (Resend answered 429 daily_quota_exceeded)`,
      ]);
      expect(lines.join('\n')).not.toContain(first);

      const postsBefore = fake.posted.length;
      const freshRefused = await register(fresh, freshInvite.token);
      const heldRefused = await register(taken.email, heldInvite.token);
      expect(freshRefused.status).toBe(503);
      expect(freshRefused.body).toMatchObject({
        code: 'mail_daily_limit_reached',
        retry_after_s: expect.any(Number),
        detail: `This instance sends no email until ${until.toISOString()}: its email provider's daily sending limit is reached.`,
      });
      expectAlike(heldRefused, freshRefused);

      const resent = await http().post('/api/auth/local/register/resend').send({ challenge_id: challengeId });
      expect(resent.status).toBe(503);
      expect(resent.body.code).toBe('mail_daily_limit_reached');

      const unknownReset = await http()
        .post('/api/auth/local/password-reset')
        .send({ email: unique('nobody') });
      const ownerReset = await http().post('/api/auth/local/password-reset').send({ email: owner.email });
      expect(ownerReset.status).toBe(503);
      expect(ownerReset.body.code).toBe('mail_daily_limit_reached');
      expectAlike(unknownReset, ownerReset);

      const changeRefused = await as(owner.session)
        .post('/api/account/email')
        .send({ new_email: unique('moving') });
      expect(changeRefused.status).toBe(503);
      expect(changeRefused.body.code).toBe('mail_daily_limit_reached');
      const changeResent = await as(owner.session)
        .post('/api/account/email/resend')
        .send({ challenge_id: changing.body.challenge_id as string });
      expect(changeResent.status).toBe(503);
      expect(changeResent.body.code).toBe('mail_daily_limit_reached');

      expect(fake.posted.length).toBe(postsBefore);
      expect(await challengesTo(first)).toEqual([{ purpose: 'sign_up', sends: 1 }]);
      expect(await challengesTo(fresh)).toEqual([]);
      expect(await challengesTo(taken.email)).toEqual([]);
      expect(await challengesTo(owner.email)).toEqual([]);
    }, 30_000);

    it('refuses a breached password at sign-in, saying no code can be emailed until midnight UTC, and begins no reset', async () => {
      await pausedNow();
      const gil = await insertAccount(db, 'limit-breached', SECRET_KEY);
      await db.query(`UPDATE users SET hashed_password = $2, password_checked_at = NULL WHERE id = $1`, [
        gil.id,
        await passwords.hashPassword(breachedPassword()),
      ]);
      const refused = await http()
        .post('/api/auth/local/login')
        .send({ email: gil.email, password: breachedPassword() })
        .expect(403);
      expect(refused.body).toEqual({
        detail:
          "That password appears in known data breaches, so it can no longer sign in. A code can't be emailed to you right now, so try again later.",
        code: 'password_breached',
        retry_after_s: expect.any(Number),
        mail_paused: 'mail_daily_limit_reached',
      });
      expect(Math.abs((refused.body.retry_after_s as number) - secondsToUtcMidnight())).toBeLessThanOrEqual(
        5,
      );
      expect(await challengesTo(gil.email)).toEqual([]);
      expect(postedTo(gil.email)).toEqual([]);
    });

    it('makes an invite with its link and tells its notices nothing, sending the provider nothing and naming each unsent message once', async () => {
      await pausedNow();
      const invitee = unique('paused-invitee');
      const postsBefore = fake.posted.length;
      const lines = await linesLoggedDuring(async () => {
        expect((await inviteTo(invitee)).emailed).toBe(false);
        await as(owner.session)
          .post('/api/account/password')
          .send({ current_password: owner.password, new_password: NEW_PASSWORD })
          .expect(200);
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      expect(fake.posted.length).toBe(postsBefore);
      const unsent = lines.filter((line) => line.startsWith('Could not email'));
      expect(unsent).toEqual([
        expect.stringMatching(
          /^Could not email invite [0-9a-f-]{36}: MailPaused: This instance sends no email until /,
        ),
        expect.stringMatching(
          new RegExp(
            `^Could not email password_changed ${owner.id}: MailPaused: This instance sends no email until `,
          ),
        ),
      ]);
      expect(lines.join('\n')).not.toContain(invitee);
      expect(lines.join('\n')).not.toContain(owner.email);
    });
  });

  describe("past Resend's monthly limit", () => {
    let app: INestApplication;
    const http = () => request(app.getHttpServer());

    beforeAll(async () => {
      fake.mode = 'accept';
      app = await bootApp(databaseUrl, fake.url);
    }, 30_000);

    afterAll(async () => {
      await app.close();
    });

    it('answers the first code past it as sent, never tries it again and logs it once as the monthly limit, then refuses every code naming no time, asking again at midnight UTC', async () => {
      const owner = await insertAccount(db, 'monthly-owner', SECRET_KEY);
      fake.mode = 'monthly_limit';
      const postsAtLimit = fake.posted.length;
      let challengeId = '';
      const lines = await linesLoggedDuring(async () => {
        const asked = await http()
          .post('/api/auth/local/password-reset')
          .send({ email: owner.email })
          .expect(202);
        challengeId = asked.body.challenge_id as string;
        const paused = await pausedWithin(app);
        expect(paused.code).toBe('mail_monthly_limit_reached');
        expect(Math.abs((paused.retry_after_s as number) - secondsToUtcMidnight())).toBeLessThanOrEqual(5);
        await sleep(PAST_FIRST_RETRY_MS);
      });
      expect(fake.posted.slice(postsAtLimit)).toEqual([
        { to: owner.email, key: `password_reset_code:${challengeId}:1` },
      ]);
      const midnight = new Date(Date.now() + secondsToUtcMidnight() * 1000);
      midnight.setUTCHours(0, 0, 0, 0);
      expect(lines.filter((line) => line.includes(challengeId))).toEqual([
        `Could not email password_reset_code ${challengeId}: MailLimitReached: Email could not be sent: Resend's monthly limit is reached, so no email is sent until Resend allows more, asking again at ${midnight.toISOString()} (Resend answered 429 monthly_quota_exceeded)`,
      ]);
      expect(lines.join('\n')).not.toContain(owner.email);

      const postsBefore = fake.posted.length;
      const ownerAgain = await http().post('/api/auth/local/password-reset').send({ email: owner.email });
      const unknown = await http()
        .post('/api/auth/local/password-reset')
        .send({ email: unique('nobody') });
      expect(ownerAgain.status).toBe(503);
      expect(ownerAgain.body).toMatchObject({
        code: 'mail_monthly_limit_reached',
        retry_after_s: expect.any(Number),
        detail:
          "This instance sends no email for now: its email provider's monthly sending limit is reached.",
      });
      expectAlike(unknown, ownerAgain);
      expect(fake.posted.length).toBe(postsBefore);
      expect(await challengesTo(owner.email)).toEqual([{ purpose: 'password_reset', sends: 1 }]);
    }, 30_000);
  });

  describe('a provider that refuses one recipient', () => {
    let app: INestApplication;
    const http = () => request(app.getHttpServer());

    beforeAll(async () => {
      fake.mode = 'accept';
      app = await bootApp(databaseUrl, fake.url);
    }, 30_000);

    afterAll(async () => {
      await app.close();
    });

    it("tries that message once and pauses nothing, so the next address's code is sent", async () => {
      const refused = await insertAccount(db, 'refused-one', SECRET_KEY);
      const asked = await http()
        .post('/api/auth/local/password-reset')
        .send({ email: refused.email })
        .expect(202);
      await sleep(PAST_FIRST_RETRY_MS);
      expect(postedTo(refused.email).map((post) => post.key)).toEqual([
        `password_reset_code:${asked.body.challenge_id as string}:1`,
      ]);
      expect(await emailPaused(app)).toBeNull();

      const next = await insertAccount(db, 'next-one', SECRET_KEY);
      const nextAsked = await http()
        .post('/api/auth/local/password-reset')
        .send({ email: next.email })
        .expect(202);
      for (const started = Date.now(); postedTo(next.email).length === 0 && Date.now() - started < 5_000;) {
        await sleep(50);
      }
      expect(postedTo(next.email).map((post) => post.key)).toEqual([
        `password_reset_code:${nextAsked.body.challenge_id as string}:1`,
      ]);
    }, 30_000);
  });

  describe('a provider that stops answering', () => {
    let app: INestApplication;
    let owner: Account;
    const http = () => request(app.getHttpServer());

    beforeAll(async () => {
      fake.mode = 'down';
      app = await bootApp(databaseUrl, fake.url);
      owner = await insertAccount(db, 'down-owner', SECRET_KEY);
    }, 30_000);

    afterAll(async () => {
      await app.close();
    });

    it('tries a code three times, then refuses every code for a minute, alike for every address, saying so to a code step', async () => {
      const asked = await http()
        .post('/api/auth/local/password-reset')
        .send({ email: owner.email })
        .expect(202);
      const challengeId = asked.body.challenge_id as string;
      const retries = MAIL_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0);
      await sleep(retries - 1_000);
      expect(await emailPaused(app)).toBeNull();
      const paused = await pausedWithin(app, retries * MAIL_RETRY_JITTER + 3_000);
      expect(postedTo(owner.email).map((post) => post.key)).toEqual([
        `password_reset_code:${challengeId}:1`,
        `password_reset_code:${challengeId}:1`,
        `password_reset_code:${challengeId}:1`,
      ]);
      expect(paused.code).toBe('mail_unavailable');
      expect(paused.retry_after_s).toBeGreaterThan(UNAVAILABLE_PAUSE_MS / 1000 - 5);
      expect(paused.retry_after_s).toBeLessThanOrEqual(UNAVAILABLE_PAUSE_MS / 1000);

      const ownerAgain = await http().post('/api/auth/local/password-reset').send({ email: owner.email });
      const unknown = await http()
        .post('/api/auth/local/password-reset')
        .send({ email: unique('nobody') });
      expect(ownerAgain.status).toBe(503);
      expect(ownerAgain.body).toMatchObject({
        code: 'mail_unavailable',
        detail: expect.stringMatching(
          /^This instance sends no email until \S+: its email provider can't be reached or is refusing its email\.$/,
        ),
      });
      expectAlike(unknown, ownerAgain);
      expect(await challengesTo(owner.email)).toEqual([{ purpose: 'password_reset', sends: 1 }]);
      expect(postedTo(owner.email)).toHaveLength(3);
    }, 60_000);
  });

  describe('asking whether mail is paused', () => {
    let app: INestApplication;
    const http = () => request(app.getHttpServer());

    beforeAll(async () => {
      fake.mode = 'accept';
      app = await bootApp(databaseUrl, fake.url, { throttled: true });
    }, 30_000);

    afterAll(async () => {
      await app.close();
    });

    it("is counted apart from the sign-in status, 120 a minute from one network, so a code step's asking never uses up the sign-in screen's", async () => {
      for (let asked = 0; asked < 120; asked++) {
        await http().get('/api/auth/local/email-pause').expect(200, { email_paused: null });
      }
      await http().get('/api/auth/local/email-pause').expect(429);
      const status = await http().get('/api/auth/local/status').expect(200);
      expect(status.body).not.toHaveProperty('email_paused');
    });
  });
});

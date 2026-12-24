import { randomUUID } from 'node:crypto';

import { Logger, type INestApplication } from '@nestjs/common';
import { decodeJwt } from 'jose';
import { Client } from 'pg';
import type request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { recordPaused, trimSignInEvents } from '../src/auth/account-events';
import { AuthSweeper } from '../src/auth/sessions/auth-sweeper';
import { revokeSessions } from '../src/auth/sessions/session-rows';
import { ACCOUNT_EVENT_LOCK_SPACE } from '../src/database/advisory-lock-spaces';
import { sqlOverClient } from '../src/database/sql-port';
import { handOver } from '../src/scripts/operator-cli';
import { insertAccount, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { refreshCookieOf } from './support/browser-jar';
import { deferred, lockProbes, pause, reached } from './support/lock-probes';
import { OidcBrowser } from './support/oidc-browser';
import { type RealIdp, startRealIdp } from './support/oidc-idp';
import { rateMinute } from './support/rate-minute';
import { REDIRECT_URI, SSO_SECRET_KEY, bootSsoApp, from, newBinding, snapshotEnv } from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';
import { stepNow, totpNow, wrongTotpNow } from './support/totp';

const SAME_SITE = { 'Sec-Fetch-Site': 'same-origin' };
const COUNTING = /AS shared\s+FROM domain_events/;

interface Recorded {
  org_id: string;
  actor_type: string;
  type: string;
  payload: Record<string, unknown>;
}

/** Who signed in, whose session was ended for them and whose sign-in was paused, each written to `domain_events` without an address and never at the cost of the act it records (constitution rows 29, 30 and 33). */
describe('security events (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let idp: RealIdp;
  let databaseUrl: string;
  let restoreEnv: () => void;
  let deletionPass: () => Promise<unknown>;
  let aMinuteLater: () => void;
  const errors: string[] = [];

  const probes = lockProbes(
    () => app,
    () => db,
  );
  const person = async (label: string): Promise<Account> => {
    const account = await insertAccount(db, label, SSO_SECRET_KEY);
    await db.query(`DELETE FROM auth_sessions WHERE user_id = $1`, [account.id]);
    return account;
  };
  const login = (who: { email: string; password: string }): request.Test =>
    from(app).post('/api/auth/local/login').send({ email: who.email, password: who.password });
  const signIn = async (who: { email: string; password: string }): Promise<string> =>
    (await login(who).expect(200)).body.token as string;
  const as = (token: string, req: request.Test): request.Test => req.set('Authorization', `Bearer ${token}`);
  const sid = (token: string): string => decodeJwt(token).sid as string;
  /** When the session `token` belongs to signed in, as its records name it. */
  const signedInAt = async (token: string): Promise<string> =>
    (
      await db.query<{ created_at: Date }>(`SELECT created_at FROM auth_sessions WHERE id = $1`, [sid(token)])
    ).rows[0]!.created_at.toISOString();
  const me = (token: string): request.Test => as(token, from(app).get('/api/auth/me'));
  const secondFactor = (token: string, factor: Record<string, string>): request.Test =>
    from(app)
      .post('/api/auth/session/second-factor')
      .send({ second_factor_token: token, ...factor });

  const recorded = async (userId: string, type: string): Promise<Recorded[]> =>
    (
      await db.query<Recorded>(
        `SELECT org_id, actor_type, type, payload FROM domain_events WHERE subject_id = $1 AND type = $2 ORDER BY created_at, id`,
        [userId, type],
      )
    ).rows;
  const payloads = async (userId: string, type: string): Promise<Array<Record<string, unknown>>> =>
    (await recorded(userId, type)).map((row) => row.payload);

  const seed = (userId: string, org: string, type: string, rows: number, ago: string, extra = {}) =>
    db.query(
      `INSERT INTO domain_events (id, org_id, actor_user_id, actor_type, type, subject_type, subject_id, payload, created_at)
       SELECT gen_random_uuid(), $2, $1::uuid, 'system', $3, 'user', $1::text, $6::json, now() - $5::interval
         FROM generate_series(1, $4)`,
      [userId, org, type, rows, ago, JSON.stringify({ seeded: true, ...extra })],
    );

  const enrol = async (
    userId: string,
    token: string,
  ): Promise<{ secret: string; backupCodes: string[]; token: string }> => {
    const started = await as(token, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
    const secret = started.body.secret as string;
    const confirmed = await as(token, from(app).post('/api/account/two-step/totp/confirm'))
      .send({ code: totpNow(secret) })
      .expect(200);
    await freshStep(userId);
    return {
      secret,
      backupCodes: confirmed.body.backup_codes as string[],
      token: confirmed.body.token as string,
    };
  };
  const freshStep = (userId: string): Promise<unknown> =>
    db.query(`UPDATE user_totp SET last_step = $2 WHERE user_id = $1`, [userId, stepNow() - 2]);

  const eventually = async (check: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await pause(25);
    }
    throw new Error('never came true');
  };

  const oidcSignIn = async (subject: string): Promise<request.Response> => {
    const { binding, bindingHash } = newBinding();
    const started = await from(app)
      .post('/api/auth/oidc/start')
      .send({ binding_hash: bindingHash })
      .expect(200);
    const back = await new OidcBrowser().authorize(
      started.body.authorize_url as string,
      REDIRECT_URI,
      subject,
    );
    return from(app)
      .post('/api/auth/oidc/complete')
      .send({ state: back.state, code: back.code, iss: back.iss, binding });
  };

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    idp = await startRealIdp({
      redirectUri: REDIRECT_URI,
      accounts: { 'sub-new': { email: 'new.person@example.com', email_verified: true, name: 'New Person' } },
    });
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    app = await bootSsoApp(databaseUrl, {
      LOCAL_AUTH_ENABLED: 'true',
      OIDC_ISSUER: idp.issuer,
      OIDC_CLIENT_ID: idp.clientId,
      OIDC_CLIENT_SECRET: idp.clientSecret,
    });
    aMinuteLater = rateMinute(app);
    const deletion = app.get(AccountDeletionService);
    deletionPass = deletion.sweep.bind(deletion);
    jest.spyOn(deletion, 'sweep').mockResolvedValue();
    jest.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
      errors.push(String(message));
    });
  }, 60_000);

  beforeEach(() => {
    errors.length = 0;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
    await db?.end();
    await idp?.stop();
    restoreEnv();
  });

  it('a sign-in is recorded once in the account’s own workspace, naming how, with exactly its four keys', async () => {
    const ann = await person('ann');
    const token = await signIn(ann);
    expect(await recorded(ann.id, 'user.signed_in')).toEqual([
      {
        org_id: ann.personalOrg,
        actor_type: 'system',
        type: 'user.signed_in',
        payload: {
          signed_in_at: await signedInAt(token),
          method: 'password',
          issuer: null,
          second_factor: null,
        },
      },
    ]);
    await login({ email: ann.email, password: 'not-the-password' }).expect(401);
    expect(await recorded(ann.id, 'user.signed_in')).toHaveLength(1);

    const made = await oidcSignIn('sub-new').then((res) => res.body);
    expect(await payloads(made.user.id as string, 'user.signed_in')).toEqual([
      {
        signed_in_at: await signedInAt(made.token as string),
        method: 'oidc',
        issuer: idp.issuer,
        second_factor: null,
      },
    ]);
  });

  it('an account opened through an invite is signed in, and recorded, as it is made', async () => {
    const owner = await person('owner');
    const org = randomUUID();
    await db.query(`INSERT INTO organizations (id, name, created_at) VALUES ($1, 'Acme', now())`, [org]);
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'owner', now())`,
      [org, owner.id],
    );
    const token = randomUUID().replaceAll('-', '');
    await db.query(
      `INSERT INTO org_invites (id, org_id, email, role, token, created_by, created_at, expires_at)
       VALUES (gen_random_uuid(), $1, 'invited@e2e.local', 'member', $2, $3, now(), now() + interval '7 days')`,
      [org, token, owner.id],
    );
    const made = await from(app)
      .post('/api/auth/local/register')
      .send({ email: 'invited@e2e.local', password: 'a-long-enough-passphrase-41', invite_token: token });
    expect(made.status).toBeLessThan(300);
    expect(await payloads(made.body.user.id as string, 'user.signed_in')).toEqual([
      {
        signed_in_at: await signedInAt(made.body.token as string),
        method: 'password',
        issuer: null,
        second_factor: null,
      },
    ]);
  });

  it('a second-factor step records nothing until its code opens the session, which names the factor it was', async () => {
    const bea = await person('bea');
    const { secret, backupCodes } = await enrol(bea.id, await signIn(bea));
    const step = async (): Promise<string> =>
      (await login(bea).expect(200)).body.second_factor_token as string;
    const [first, second] = [await step(), await step()];
    expect(await payloads(bea.id, 'user.signed_in')).toHaveLength(1);

    const byApp = await secondFactor(first, { totp: totpNow(secret) }).expect(200);
    const byCode = await secondFactor(second, { backup_code: backupCodes[0]! }).expect(200);
    expect((await payloads(bea.id, 'user.signed_in')).slice(1)).toEqual([
      {
        signed_in_at: await signedInAt(byApp.body.token as string),
        method: 'password',
        issuer: null,
        second_factor: 'totp',
      },
      {
        signed_in_at: await signedInAt(byCode.body.token as string),
        method: 'password',
        issuer: null,
        second_factor: 'backup_code',
      },
    ]);
  });

  it('every ending but a sign-out is recorded, one row an act, with its reason and how many sessions it ended', async () => {
    const cal = await person('cal');
    const opened = await login(cal).expect(200);
    const here = opened.body.token as string;
    const opening = await signedInAt(here);
    await as(here, from(app).post('/api/auth/session/reverify')).send({ password: cal.password }).expect(200);
    const gone = await signIn(cal);
    await as(gone, from(app).post('/api/auth/session/sign-out')).set(SAME_SITE).expect(204);
    await me(gone).expect(401);
    expect(await payloads(cal.id, 'user.session_revoked')).toEqual([]);
    expect(await payloads(cal.id, 'user.signed_in')).toHaveLength(2);

    const phone = await signIn(cal);
    const tablet = await signIn(cal);
    await as(here, from(app).delete(`/api/account/sessions/${sid(phone)}`)).expect(204);
    await as(tablet, from(app).delete(`/api/account/sessions/${sid(tablet)}`)).expect(204);
    await signIn(cal);
    await signIn(cal);
    const others = await as(here, from(app).post('/api/account/sessions/revoke-others')).expect(200);
    expect(others.body.revoked).toBe(2);
    // Kept under a new id, it is still the session that signed in then.
    const cookie = `sarati_refresh=${refreshCookieOf(others)!.value}`;
    const renewal = () => from(app).post('/api/auth/session/refresh').set('Cookie', cookie).set(SAME_SITE);
    await renewal().expect(200);
    await db.query(`UPDATE auth_sessions SET rotated_at = now() - interval '5 minutes' WHERE id = $1`, [
      sid(others.body.token as string),
    ]);
    await renewal().expect(401);
    const last = await signIn(cal);
    await db.query('BEGIN');
    expect(await revokeSessions(sqlOverClient(db), cal.id, 'operator')).toBe(1);
    await db.query('COMMIT');
    await db.query('BEGIN');
    expect(await revokeSessions(sqlOverClient(db), cal.id, 'operator')).toBe(0);
    await db.query('COMMIT');

    expect(await payloads(cal.id, 'user.session_revoked')).toEqual([
      { reason: 'revoked', sessions: 1, signed_in_at: await signedInAt(phone) },
      { reason: 'revoked', sessions: 1, signed_in_at: await signedInAt(tablet) },
      { reason: 'others_revoked', sessions: 2, signed_in_at: null },
      { reason: 'refresh_reuse', sessions: 1, signed_in_at: opening },
      { reason: 'operator', sessions: 1, signed_in_at: await signedInAt(last) },
    ]);
  });

  it('a waiting second-factor step that ends is no session, so it records nothing', async () => {
    const dot = await person('dot');
    await enrol(dot.id, await signIn(dot));
    await login(dot).expect(200);
    await db.query(
      `UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'signed_out' WHERE user_id = $1 AND state = 'active'`,
      [dot.id],
    );
    await db.query('BEGIN');
    expect(await revokeSessions(sqlOverClient(db), dot.id, 'operator')).toBe(0);
    await db.query('COMMIT');
    expect(await payloads(dot.id, 'user.session_revoked')).toEqual([]);
  });

  describe('a pause', () => {
    const tenWrong = async (email: string): Promise<void> => {
      for (let i = 0; i < 10; i++) await login({ email, password: `wrong-password-${i}` }).expect(401);
    };
    const endPause = (): Promise<unknown> =>
      db.query(
        `UPDATE sign_in_failures SET paused_until = now() - interval '1 second' WHERE paused_until IS NOT NULL`,
      );

    it('is recorded for the account alone, and one that starts again the same day raises its row’s count', async () => {
      const eve = await person('eve');
      await tenWrong(eve.email);
      await eventually(async () => (await payloads(eve.id, 'user.sign_in_paused')).length === 1);
      const [first] = await payloads(eve.id, 'user.sign_in_paused');
      expect(first).toEqual({
        factor: 'password',
        paused_until: expect.any(String),
        count: 1,
        last_at: expect.any(String),
      });
      await login(eve).expect(401);

      await endPause();
      await tenWrong(eve.email);
      await eventually(async () => (await payloads(eve.id, 'user.sign_in_paused'))[0]!.count === 2);
      const again = await payloads(eve.id, 'user.sign_in_paused');
      expect(again).toHaveLength(1);
      expect(Date.parse(again[0]!.paused_until as string)).toBeGreaterThan(
        Date.parse(first!.paused_until as string),
      );

      const before = await db.query(`SELECT 1 FROM domain_events WHERE type = 'user.sign_in_paused'`);
      await tenWrong('nobody.at.all@e2e.local');
      await pause(300);
      const after = await db.query(`SELECT 1 FROM domain_events WHERE type = 'user.sign_in_paused'`);
      expect(after.rowCount).toBe(before.rowCount);
    });

    it('is not recorded when the tenth password is right', async () => {
      const fay = await person('fay');
      for (let i = 0; i < 9; i++)
        await login({ email: fay.email, password: `wrong-${i}-password` }).expect(401);
      await signIn(fay);
      await pause(300);
      expect(await payloads(fay.id, 'user.sign_in_paused')).toEqual([]);
    });

    it('of the second factor at sign-in has a row of its own, though the wrong code’s own writes are rolled back', async () => {
      const gus = await person('gus');
      const { secret } = await enrol(gus.id, await signIn(gus));
      const wrongAtSignIn = async (codes: number): Promise<void> => {
        const step = (await login(gus).expect(200)).body.second_factor_token as string;
        for (let i = 0; i < codes; i++) await secondFactor(step, { totp: wrongTotpNow(secret) });
      };
      await wrongAtSignIn(5);
      await wrongAtSignIn(5);
      await eventually(async () => (await payloads(gus.id, 'user.sign_in_paused')).length === 1);

      await endPause();
      await wrongAtSignIn(5);
      await wrongAtSignIn(5);
      await eventually(async () => (await payloads(gus.id, 'user.sign_in_paused'))[0]!.count === 2);
      await tenWrong(gus.email);
      await eventually(async () => (await payloads(gus.id, 'user.sign_in_paused')).length === 2);
      expect(
        (await payloads(gus.id, 'user.sign_in_paused')).map(({ factor, count }) => ({ factor, count })),
      ).toEqual([
        { factor: 'second_factor', count: 2 },
        { factor: 'password', count: 1 },
      ]);
      expect(await payloads(gus.id, 'user.confirm_paused')).toEqual([]);
    });

    const tenWrongOn = async (token: string, given: Record<string, string>): Promise<void> => {
      aMinuteLater();
      const answers: number[] = [];
      for (let i = 0; i < 10; i++)
        answers.push((await as(token, from(app).post('/api/auth/session/reverify')).send(given)).status);
      expect(answers.at(-1)).toBe(429);
    };
    const WRONG = { password: 'not-the-password-at-all' };

    it('on a device that’s signed in is recorded as its own kind, for each factor and each device, naming when that device signed in', async () => {
      const una = await person('una');
      const [stolen, own] = [await signIn(una), await signIn(una)];
      const [stolenAt, ownAt] = [await signedInAt(stolen), await signedInAt(own)];
      await tenWrongOn(stolen, WRONG);
      await eventually(async () => (await payloads(una.id, 'user.confirm_paused')).length === 1);
      await tenWrongOn(own, WRONG);
      await eventually(async () => (await payloads(una.id, 'user.confirm_paused')).length === 2);
      await db.query(`UPDATE auth_sessions SET authenticated_at = now() WHERE id = $1`, [sid(own)]);
      const { secret, token } = await enrol(una.id, own);
      await tenWrongOn(token, { totp: wrongTotpNow(secret) });
      await eventually(async () => (await payloads(una.id, 'user.confirm_paused')).length === 3);
      await as(token, from(app).post('/api/auth/session/reverify')).send({ totp: wrongTotpNow(secret) });
      await pause(300);

      const paused = (factor: string, signed_in_at: string) => ({
        factor,
        paused_until: expect.any(String) as unknown,
        signed_in_at,
        issuer: null,
      });
      const [first, ...rest] = await payloads(una.id, 'user.confirm_paused');
      expect([first, ...rest]).toEqual([
        paused('password', stolenAt),
        paused('password', ownAt),
        paused('second_factor', ownAt),
      ]);
      const left = Date.parse(first!.paused_until as string) - Date.now();
      expect(left).toBeGreaterThan(3_500_000);
      expect(left).toBeLessThanOrEqual(3_600_000);
      expect((await payloads(una.id, 'user.signed_in')).map((row) => row.signed_in_at)).toEqual([
        stolenAt,
        ownAt,
      ]);
      expect(await payloads(una.id, 'user.sign_in_paused')).toEqual([]);
      expect(errors).toEqual([]);
    });

    it('on devices signed in through a provider, counted together, is recorded once, naming the provider and when the device that gave the last try signed in', async () => {
      const wyn = (await oidcSignIn('sub-new')).body;
      await db.query(
        `UPDATE users SET hashed_password = p.hashed_password FROM users p WHERE users.id = $1 AND p.id = $2`,
        [wyn.user.id, (await person('wyn')).id],
      );
      const other = (await oidcSignIn('sub-new')).body.token as string;
      const guess = (token: string) => as(token, from(app).post('/api/auth/session/reverify')).send(WRONG);
      aMinuteLater();
      for (let i = 0; i < 9; i++) await guess(wyn.token as string).expect(401);
      await guess(other).expect(429);
      await guess(wyn.token as string).expect(429);
      await pause(300);
      expect(await payloads(wyn.user.id as string, 'user.confirm_paused')).toEqual([
        {
          factor: 'password',
          paused_until: expect.any(String),
          signed_in_at: await signedInAt(other),
          issuer: idp.issuer,
        },
      ]);
    });

    it('on a device past the day’s twenty of its factor shares one row, which names the last', async () => {
      const vic = await person('vic');
      await seed(vic.id, vic.personalOrg, 'user.confirm_paused', 20, '0 seconds', { factor: 'password' });
      const token = await signIn(vic);
      await tenWrongOn(token, WRONG);
      await eventually(async () => (await payloads(vic.id, 'user.confirm_paused')).length === 21);
      const rows = await payloads(vic.id, 'user.confirm_paused');
      expect(rows.filter((row) => row.count !== undefined)).toEqual([
        {
          factor: 'password',
          paused_until: expect.any(String),
          signed_in_at: await signedInAt(token),
          issuer: null,
          count: 1,
          last_at: expect.any(String),
        },
      ]);
    });
  });

  /** What a record allows Postgres, per lock and in all, before each of its statements; `allow` may give it other limits. */
  const recordLimits = (allow: (asked: string[]) => string[] | Promise<string[]>) => {
    const asked: string[][] = [];
    const query = DataSource.prototype.query;
    // Below the entity manager, whose `query` the probes spy on: a second spy there would take the first one's place.
    const spy = jest.spyOn(DataSource.prototype, 'query').mockImplementation(async function (
      this: DataSource,
      ...[text, params, runner]: Parameters<DataSource['query']>
    ) {
      const limits = params as string[];
      // Once a record is written, the transaction gets back its own limits, which are none here.
      if (!text.includes("set_config('lock_timeout'") || !limits.every((limit) => limit.endsWith('ms')))
        return query.call(this, text, params, runner);
      asked.push(limits);
      return query.call(this, text, await allow(limits), runner);
    });
    return { asked, restore: () => spy.mockRestore() };
  };
  /** A record waits for a lock as long as it takes, so a race held open on a busy machine is judged by its outcome, not by the quarter of a second a record gives a lock. */
  const patientRecords = () => recordLimits(() => ['30s', '30s']);

  describe('twenty rows a day', () => {
    it('holds for two sign-ins at the same moment: one is the twentieth, the other starts the shared row', async () => {
      const hal = await person('hal');
      await seed(hal.id, hal.personalOrg, 'user.signed_in', 19, '0 seconds');
      const patient = patientRecords();
      const counted = probes.holdQuery(COUNTING, 'after');
      try {
        const first = signIn(hal);
        await reached(counted.arrived, 'the first sign-in');
        // Without the account's lock the second counts nineteen too, and settles while the first is held.
        const second = signIn(hal);
        await probes.lockWaiters(1, { until: second });
        counted.release();
        await Promise.all([first, second]);
      } finally {
        counted.restore();
        patient.restore();
      }
      const rows = await payloads(hal.id, 'user.signed_in');
      expect(rows.filter((row) => row.count === undefined)).toHaveLength(20);
      expect(rows.filter((row) => row.count !== undefined).map((row) => row.count)).toEqual([1]);
      expect(errors).toEqual([]);
    });

    it('leaves the first twenty as they were, counts the rest in one row naming the last, and starts again the next day', async () => {
      const ida = await person('ida');
      await seed(ida.id, ida.personalOrg, 'user.signed_in', 20, '0 seconds');
      await seed(ida.id, ida.personalOrg, 'user.session_revoked', 20, '0 seconds');
      await seed(ida.id, ida.personalOrg, 'user.signed_in', 1, '1 day', { count: 7 });
      const tokens = [await signIn(ida), await signIn(ida), await signIn(ida)];
      const lastSignIn = await signedInAt(tokens[2]!);
      await as(tokens[2]!, from(app).post('/api/account/sessions/revoke-others')).expect(200);

      const rows = await payloads(ida.id, 'user.signed_in');
      expect(rows.filter((row) => row.count === undefined)).toEqual(
        Array.from({ length: 20 }, () => ({ seeded: true })),
      );
      expect(rows.filter((row) => row.count !== undefined)).toEqual([
        { seeded: true, count: 7 },
        {
          signed_in_at: lastSignIn,
          method: 'password',
          issuer: null,
          second_factor: null,
          count: 3,
          last_at: expect.any(String),
        },
      ]);
      expect((await payloads(ida.id, 'user.session_revoked')).at(-1)).toMatchObject({
        sessions: 2,
        count: 1,
      });
    });
  });

  describe('a record that can’t be written', () => {
    it('is lost alone: the person is signed in, the session is ended, and the log names the event and the account, never the address', async () => {
      const jan = await person('jan');
      await db.query(
        `CREATE FUNCTION refuse_sign_in_events() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'refused for ${jan.email}'; END $$`,
      );
      await db.query(
        `CREATE TRIGGER refuse_sign_in_events BEFORE INSERT ON domain_events FOR EACH ROW
         WHEN (NEW.type IN ('user.signed_in', 'user.session_revoked', 'user.confirm_paused'))
         EXECUTE FUNCTION refuse_sign_in_events()`,
      );
      try {
        const here = await signIn(jan);
        const phone = await signIn(jan);
        await me(here).expect(200);
        await as(here, from(app).delete(`/api/account/sessions/${sid(phone)}`)).expect(204);
        await me(phone).expect(401);
        aMinuteLater();
        const guess = () =>
          as(here, from(app).post('/api/auth/session/reverify')).send({
            password: 'not-the-password-at-all',
          });
        for (let i = 0; i < 9; i++) await guess().expect(401);
        expect((await guess().expect(429)).body.code).toBe('confirm_paused');
        await eventually(() => Promise.resolve(errors.length === 4));
      } finally {
        await db.query('DROP TRIGGER refuse_sign_in_events ON domain_events');
        await db.query('DROP FUNCTION refuse_sign_in_events()');
      }
      expect(await recorded(jan.id, 'user.signed_in')).toEqual([]);
      expect(errors).toEqual([
        `Lost the record user.signed_in of account ${jan.id} (P0001)`,
        `Lost the record user.signed_in of account ${jan.id} (P0001)`,
        `Lost the record user.session_revoked of account ${jan.id} (P0001)`,
        `Lost the record user.confirm_paused of account ${jan.id} (P0001)`,
      ]);
    });

    it('is given up after a quarter of a second behind a lock, the table’s or the account’s', async () => {
      const kim = await person('kim');
      const side = new Client({ connectionString: databaseUrl });
      await side.connect();
      // Only the lock's limit can end it, however slowly the machine gets there.
      const { asked, restore } = recordLimits(([lockWait]) => [lockWait!, '30s']);
      try {
        for (const [lock, params] of [
          ['LOCK TABLE domain_events IN SHARE MODE', []],
          ['SELECT pg_advisory_xact_lock($1, hashtext($2))', [ACCOUNT_EVENT_LOCK_SPACE, kim.id]],
        ] as const) {
          await side.query('BEGIN');
          await side.query(lock, [...params]);
          await signIn(kim);
          await side.query('ROLLBACK');
        }
      } finally {
        restore();
        await side.end();
      }
      expect(new Set(asked.map(([lockWait]) => lockWait))).toEqual(new Set(['250ms']));
      expect(await recorded(kim.id, 'user.signed_in')).toEqual([]);
      const lost = `Lost the record user.signed_in of account ${kim.id} (55P03)`;
      expect(errors).toEqual([lost, lost]);
    });

    it('is given up after a second in all when the database is slow, and leaves the transaction its own limits', async () => {
      const lou = await person('lou');
      await db.query(
        `CREATE FUNCTION slow_events() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_sleep(60); RETURN NEW; END $$`,
      );
      await db.query(
        `CREATE TRIGGER slow_events BEFORE INSERT ON domain_events FOR EACH ROW
         WHEN (NEW.type = 'user.signed_in') EXECUTE FUNCTION slow_events()`,
      );
      const began = Date.now();
      const { asked, restore } = recordLimits(async (limits) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return limits;
      });
      try {
        await signIn(lou);
      } finally {
        restore();
        await db.query('DROP TRIGGER slow_events ON domain_events');
        await db.query('DROP FUNCTION slow_events()');
      }
      expect(Date.now() - began).toBeGreaterThanOrEqual(900);
      const left = asked.map(([, inAll]) => parseInt(inAll!, 10));
      expect(left[0]).toBeLessThanOrEqual(1_000);
      // Each statement gets what is left of the second, never a second of its own.
      expect(left.length).toBeGreaterThan(1);
      left.slice(1).forEach((ms, i) => expect(ms).toBeLessThan(left[i]!));
      expect(errors).toEqual([`Lost the record user.signed_in of account ${lou.id} (57014)`]);

      await db.query('BEGIN');
      await db.query(`SET LOCAL statement_timeout = '7s'`);
      await db.query(`SET LOCAL lock_timeout = '6s'`);
      expect(await revokeSessions(sqlOverClient(db), lou.id, 'operator')).toBe(1);
      const limits = await db.query(
        `SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock_wait`,
      );
      expect(limits.rows).toEqual([{ statement: '7s', lock_wait: '6s' }]);
      await db.query('COMMIT');
      expect(await payloads(lou.id, 'user.session_revoked')).toHaveLength(1);
    });
  });

  describe('an API key', () => {
    const keyEvents = async (userId: string) =>
      (
        await db.query(
          `SELECT type, org_id, actor_user_id, actor_type, subject_type, subject_id, payload FROM domain_events
            WHERE type LIKE 'api_key.%' AND payload ->> 'user_id' = $1 ORDER BY created_at, id`,
          [userId],
        )
      ).rows;
    const make = (token: string, name: string, attempt: string = randomUUID()): request.Test =>
      as(token, from(app).post('/api/api-keys'))
        .set('Idempotency-Key', attempt)
        .send({ name, scopes: ['workflow:read', 'run:dry'] });

    it('is recorded as it is made and once as it is revoked, in the workspace it acts in, naming no part of it', async () => {
      const may = await person('may');
      const token = await signIn(may);
      const attempt = randomUUID();
      const { body: key } = await make(token, 'ci', attempt).expect(201);
      await make(token, 'ci', attempt).expect(409);
      const { body: other } = await make(token, 'other').expect(201);
      const about = {
        org_id: may.personalOrg,
        actor_user_id: may.id,
        actor_type: 'user',
        subject_type: 'api_key',
      };
      const scopes = ['workflow:read', 'run:dry'];
      expect(await keyEvents(may.id)).toEqual([
        {
          ...about,
          type: 'api_key.created',
          subject_id: key.id,
          payload: { name: 'ci', user_id: may.id, scopes },
        },
        {
          ...about,
          type: 'api_key.created',
          subject_id: other.id,
          payload: { name: 'other', user_id: may.id, scopes },
        },
      ]);

      await as(token, from(app).delete(`/api/api-keys/${key.id}`)).expect(200);
      const revokedAt = async (): Promise<unknown> =>
        (await db.query(`SELECT revoked_at FROM api_keys WHERE id = $1`, [key.id])).rows[0].revoked_at;
      const first = await revokedAt();
      await as(token, from(app).delete(`/api/api-keys/${key.id}`)).expect(200);
      expect(await revokedAt()).toEqual(first);
      await as(token, from(app).post('/api/api-keys/revoke-by-idempotency-key'))
        .send({ idempotency_key: attempt })
        .expect(200, { status: 'none' });
      await as(token, from(app).delete(`/api/api-keys/${randomUUID()}`)).expect(404);
      const stranger = await signIn(await person('stranger'));
      await as(stranger, from(app).delete(`/api/api-keys/${other.id}`)).expect(404);

      const events = await keyEvents(may.id);
      expect(events.slice(2)).toEqual([
        {
          ...about,
          type: 'api_key.revoked',
          subject_id: key.id,
          payload: { name: 'ci', user_id: may.id, reason: 'holder' },
        },
      ]);
      expect(JSON.stringify(events)).not.toContain((key.key as string).slice(0, 8));
    });

    it('is not made when its record is refused, and is revoked all the same', async () => {
      const nan = await person('nan');
      const token = await signIn(nan);
      const { body: key } = await make(token, 'kept').expect(201);
      await db.query(
        `CREATE FUNCTION refuse_key_events() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`,
      );
      await db.query(
        `CREATE TRIGGER refuse_key_events BEFORE INSERT ON domain_events FOR EACH ROW
         WHEN (NEW.type LIKE 'api_key.%') EXECUTE FUNCTION refuse_key_events()`,
      );
      try {
        await make(token, 'never').expect(500);
        await as(token, from(app).delete(`/api/api-keys/${key.id}`)).expect(200);
      } finally {
        await db.query('DROP TRIGGER refuse_key_events ON domain_events');
        await db.query('DROP FUNCTION refuse_key_events()');
      }
      const { rows } = await db.query(
        `SELECT name, revoked_at IS NOT NULL AS revoked FROM api_keys WHERE user_id = $1`,
        [nan.id],
      );
      expect(rows).toEqual([{ name: 'kept', revoked: true }]);
      expect((await keyEvents(nan.id)).map((e) => e.type)).toEqual(['api_key.created']);
      expect(errors).toContain(`Lost the record api_key.revoked of account ${nan.id} (P0001)`);
    });
  });

  it('an account the operator hands over has each provider, key and connected agent it loses recorded, by no person', async () => {
    const ola = await insertAccount(db, 'ola', SSO_SECRET_KEY, { vouched: true });
    await db.query(
      `INSERT INTO user_identities (id, user_id, issuer, subject, created_at) VALUES (gen_random_uuid(), $1, $2, 'sub-ola', now())`,
      [ola.id, idp.issuer],
    );
    await insertApiKey(db, ola.id, ola.personalOrg);
    const agent = (redeemed: boolean): Promise<unknown> =>
      db.query(
        `INSERT INTO agent_grants (id, user_id, org_id, client_id, client_name, scopes, resource, redirect_uri, code_challenge, code_hash,
                                   code_expires_at, code_redeemed_at)
         VALUES (gen_random_uuid(), $1, $2, 'client-1', 'Agent', '["workflow:read"]', 'r', 'u', 'c', $3, now(), CASE WHEN $4 THEN now() END)`,
        [ola.id, ola.personalOrg, randomUUID(), redeemed],
      );
    await agent(true);
    await agent(false);
    await db.query('BEGIN');
    expect(await handOver(sqlOverClient(db), ola.id)).toEqual({ issuers: [idp.issuer], keys: 1, agents: 1 });
    await db.query('COMMIT');

    const { rows } = await db.query(
      `SELECT type, actor_type, payload FROM domain_events
        WHERE org_id = $1 AND type IN ('user.identity_unlinked', 'api_key.revoked', 'agent.disconnected') ORDER BY type`,
      [ola.personalOrg],
    );
    expect(rows).toEqual([
      {
        type: 'agent.disconnected',
        actor_type: 'system',
        payload: { name: 'Agent', user_id: ola.id, client_id: 'client-1', reason: 'operator' },
      },
      {
        type: 'api_key.revoked',
        actor_type: 'system',
        payload: { name: expect.any(String), user_id: ola.id, reason: 'operator' },
      },
      {
        type: 'user.identity_unlinked',
        actor_type: 'system',
        payload: { issuer: idp.issuer, via: 'operator' },
      },
    ]);
  });

  it('a deleted account keeps none of its records, and a pause past its mark is not recorded', async () => {
    const pat = await person('pat');
    const token = await signIn(pat);
    await as(token, from(app).post('/api/api-keys'))
      .send({ name: 'ci', scopes: ['workflow:read'] })
      .expect(201);
    const held = async (): Promise<number> =>
      (
        await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM domain_events WHERE position($1 in subject_id) > 0 OR position($1 in payload::text) > 0`,
          [pat.id],
        )
      ).rows[0]!.n;
    expect(await held()).toBe(2);

    await as(token, from(app).post('/api/account/deletion')).send({ confirm_email: pat.email }).expect(202);
    const marked = await held();
    for (const lastTry of [null, { signedInAt: new Date(), issuer: null }])
      await recordPaused(app.get(DataSource), pat.id, { factor: 'password', until: new Date(), lastTry });
    expect(await held()).toBe(marked);
    expect(errors).toEqual([]);

    await deletionPass();
    expect(await held()).toBe(0);
  });

  describe('the trim', () => {
    it('deletes the four sign-in types past ninety days, however many, and nothing else', async () => {
      const lee = await person('lee');
      const types = ['user.signed_in', 'user.session_revoked', 'user.sign_in_paused', 'user.confirm_paused'];
      await seed(lee.id, lee.personalOrg, 'user.signed_in', 2_300, '91 days');
      for (const type of types) {
        await seed(lee.id, lee.personalOrg, type, 1, '91 days');
        await seed(lee.id, lee.personalOrg, type, 1, '89 days');
      }
      const kept = ['user.password_changed', 'user.email_changed', 'user.provisioned', 'org.invite_emailed'];
      for (const type of kept) await seed(lee.id, lee.personalOrg, type, 1, '400 days');

      expect(await trimSignInEvents(app.get(EntityManager))).toBe(2_304);
      const { rows } = await db.query<{ type: string; n: number }>(
        `SELECT type, count(*)::int AS n FROM domain_events WHERE subject_id = $1 GROUP BY type ORDER BY type`,
        [lee.id],
      );
      expect(rows).toEqual([...kept, ...types].sort().map((type) => ({ type, n: 1 })));
    });

    const endedLongAgo = async (label: string): Promise<string> => {
      const who = await person(label);
      await db.query(
        `INSERT INTO auth_sessions (id, user_id, method, refresh_hash, authenticated_at, expires_at)
         VALUES (gen_random_uuid(), $1, 'password', repeat('0', 64), now() - interval '9 days', now() - interval '2 days')`,
        [who.id],
      );
      return who.id;
    };
    const swept = (userId: string) => async (): Promise<boolean> =>
      (await db.query(`SELECT 1 FROM auth_sessions WHERE user_id = $1`, [userId])).rowCount === 0;

    it.each([
      ['hangs', () => deferred().promise.then(() => undefined)],
      ['fails', () => Promise.reject(new Error('the trim broke'))],
    ])('that %s holds up nothing else the sweeper does', async (_how, trim) => {
      const userId = await endedLongAgo('mia');
      const query = EntityManager.prototype.query;
      const spy = jest.spyOn(EntityManager.prototype, 'query').mockImplementation(function (
        this: EntityManager,
        text: string,
        params?: Parameters<EntityManager['query']>[1],
      ) {
        return /DELETE FROM domain_events WHERE id IN/.test(text) ? trim() : query.call(this, text, params);
      });
      const sweeper = new AuthSweeper(
        ...([
          Reflect.get(app.get(AuthSweeper), 'dataSource'),
          Reflect.get(app.get(AuthSweeper), 'deadline'),
        ] as ConstructorParameters<typeof AuthSweeper>),
      );
      try {
        sweeper.onApplicationBootstrap();
        await eventually(swept(userId));
        expect(spy.mock.calls.some(([text]) => /DELETE FROM domain_events WHERE id IN/.test(text))).toBe(
          true,
        );
        const nextPass = await endedLongAgo('mia-again');
        (Reflect.get(sweeper, 'run') as () => void).call(sweeper);
        await eventually(swept(nextPass));
      } finally {
        spy.mockRestore();
        clearInterval(Reflect.get(sweeper, 'timer') as NodeJS.Timeout);
        clearInterval(Reflect.get(sweeper, 'trimTimer') as NodeJS.Timeout);
      }
    });
  });
});

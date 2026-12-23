import { randomBytes } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { writePassword } from '../src/auth/credentials';
import { hashPassword, MAX_PASSWORD_LENGTH, verifyPassword } from '../src/auth/local/password';
import { configureApp } from '../src/bootstrap';
import { sqlOverClient } from '../src/database/sql-port';
import { insertAccount, sessionFor, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { lockProbes, pause, reached } from './support/lock-probes';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { breachedPassword, PASSWORD_CHANGED_SUBJECT, withoutPassword } from './support/passwords';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-password-changes';
const FRONTEND_URL = 'http://127.0.0.1:3999';
const ISSUER = 'https://idp.e2e.local';
const NEW_PASSWORD = 'a-new-passphrase-nobody-guessed';
const ELEVEN_MINUTES_MS = 11 * 60_000;
const BOOT_VARS = [
  'SMTP_HOST',
  'SMTP_PORT',
  'EMAIL_FROM',
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'LOCAL_AUTH_ENABLED',
];

async function bootApp(databaseUrl: string, env: Record<string, string>): Promise<INestApplication> {
  for (const name of BOOT_VARS) delete process.env[name];
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl,
    PGBOSS_ENABLED: 'false',
    DBOS_ENABLED: 'false',
    MOCK_AUTH: 'false',
    SECRET_KEY,
    FRONTEND_URL,
    DRIFT_POLL_INTERVAL_SECONDS: '0',
    OIDC_ISSUER: ISSUER,
    OIDC_CLIENT_ID: 'sarati-e2e',
    OIDC_CLIENT_SECRET: 'an-e2e-client-secret',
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
  await listenOnLoopback(app);
  return app;
}

/** Settings → Security → Password changes the signed-in account's password, or gives it a first one, ending every other session it has (constitution rows 20 and 30). */
describe('changing or adding a password (e2e, isolated DB)', () => {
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
  const backendWaiting = async (pid: number): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      const { rows } = await db.query(
        `SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`,
        [pid],
      );
      if (rows.length > 0) return;
      await pause(25);
    }
    throw new Error(`backend ${pid} never waited`);
  };
  const hashOf = async (userId: string): Promise<string | null> =>
    (await db.query<{ h: string | null }>(`SELECT hashed_password AS h FROM users WHERE id = $1`, [userId]))
      .rows[0]!.h;
  const events = async (userId: string): Promise<unknown[]> =>
    (
      await db.query(
        `SELECT payload FROM domain_events WHERE type = 'user.password_changed' AND actor_user_id = $1 ORDER BY created_at`,
        [userId],
      )
    ).rows;

  describe('with passwords on', () => {
    let app: INestApplication;
    let catcher: MailCatcher;
    const http = () => request(app.getHttpServer());
    const { lockWaiters, holdQuery } = lockProbes(
      () => app,
      () => db,
    );
    const change = (token: string, body: { current_password?: string; new_password: string }) =>
      http().post('/api/account/password').set('Authorization', `Bearer ${token}`).send(body);
    const me = (token: string) => http().get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    const login = (email: string, password: string) =>
      http().post('/api/auth/local/login').send({ email, password });
    const reverify = (token: string, password: string) =>
      http().post('/api/auth/session/reverify').set('Authorization', `Bearer ${token}`).send({ password });

    beforeAll(async () => {
      catcher = await startMailCatcher();
      app = await bootApp(databaseUrl, {
        LOCAL_AUTH_ENABLED: 'true',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(catcher.port),
        EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
      });
    }, 30_000);

    afterAll(async () => {
      await app.close();
      await catcher.close();
    });

    beforeEach(async () => {
      await db.query(`DELETE FROM sign_in_failures`);
    });

    it('changes the password with the current one, keeping this session and ending every other', async () => {
      const ada = await person('change-ada');
      const stale = await sessionFor(db, ada.id, SECRET_KEY, { verifiedAgoMs: ELEVEN_MINUTES_MS });
      const other = await sessionFor(db, ada.id, SECRET_KEY);
      const changed = await change(stale, {
        current_password: ada.password,
        new_password: NEW_PASSWORD,
      }).expect(200);
      expect(changed.headers['cache-control']).toBe('no-store');

      await me(changed.body.token as string).expect(200);
      for (const ended of [ada.session, other, stale]) {
        expect((await me(ended).expect(401)).body.code).toBe('token_rejected');
      }
      await login(ada.email, ada.password).expect(401);
      await login(ada.email, NEW_PASSWORD).expect(200);
      expect(await events(ada.id)).toEqual([{ payload: { via: 'change' } }]);
      const notice = await catcher.to(ada.email, PASSWORD_CHANGED_SUBJECT);
      expect(notice.text).toContain("was just changed from the account's settings");
      expect(notice.text).toContain('Every other device signed in to the account was signed out.');
    });

    it('changes the password of an account at a Clerk placeholder address, which signs in with it, and mails that address nothing', async () => {
      const email = 'user_placeholderpassword01@users.clerk.local';
      const pia = await insertAccount(db, 'placeholder-pia', SECRET_KEY, { email });
      await login(email, pia.password).expect(200);
      await change(pia.session, { current_password: pia.password, new_password: NEW_PASSWORD }).expect(200);
      await login(email, NEW_PASSWORD).expect(200);
      const next = await person('placeholder-after');
      await change(next.session, { current_password: next.password, new_password: NEW_PASSWORD }).expect(200);
      await catcher.to(next.email, PASSWORD_CHANGED_SUBJECT);
      expect(catcher.messages.filter((m) => m.to.includes(email))).toEqual([]);
    });

    it('refuses a wrong current password without signing out, and counts it', async () => {
      const bo = await person('change-bo');
      const res = await change(bo.session, {
        current_password: 'not-the-password',
        new_password: NEW_PASSWORD,
      });
      expect({ status: res.status, code: res.body.code }).toEqual({
        status: 400,
        code: 'current_password_invalid',
      });
      await me(bo.session).expect(200);
      expect(await verifyPassword(bo.password, await hashOf(bo.id))).toBe(true);
      const { rows } = await db.query(`SELECT failures FROM sign_in_failures`);
      expect(rows).toEqual([{ failures: 1 }]);
    });

    it('refuses a current password that is not a string as a malformed request, counting nothing', async () => {
      const bea = await person('change-null');
      for (const current of [null, 42]) {
        const res = await change(bea.session, {
          current_password: current as unknown as string,
          new_password: NEW_PASSWORD,
        });
        expect(res.status).toBe(400);
      }
      expect(await verifyPassword(bea.password, await hashOf(bea.id))).toBe(true);
      expect((await db.query(`SELECT 1 FROM sign_in_failures`)).rows).toEqual([]);
    });

    it('asks an account that has a password for it, however recently it signed in or confirmed it is you', async () => {
      const cy = await person('change-cy');
      const stale = await sessionFor(db, cy.id, SECRET_KEY, { verifiedAgoMs: ELEVEN_MINUTES_MS });
      const renewed = (await reverify(stale, cy.password).expect(200)).body.token as string;
      for (const token of [cy.session, renewed]) {
        const res = await change(token, { new_password: NEW_PASSWORD });
        expect({ status: res.status, code: res.body.code }).toEqual({
          status: 400,
          code: 'current_password_required',
        });
      }
      expect(await verifyPassword(cy.password, await hashOf(cy.id))).toBe(true);
      expect((await db.query(`SELECT failures FROM sign_in_failures`)).rows).toEqual([]);
      await change(renewed, { current_password: cy.password, new_password: NEW_PASSWORD }).expect(200);
      await login(cy.email, NEW_PASSWORD).expect(200);
    });

    it('gives an account without a password a first one once it has signed in recently', async () => {
      const di = await person('set-di');
      await withoutPassword(db, di.id, { clerk: true });
      const signedIn = await sessionFor(db, di.id, SECRET_KEY);
      const longAgo = await sessionFor(db, di.id, SECRET_KEY, { verifiedAgoMs: ELEVEN_MINUTES_MS });
      expect((await change(longAgo, { new_password: NEW_PASSWORD }).expect(403)).body.code).toBe(
        'reauth_required',
      );
      await change(signedIn, { new_password: NEW_PASSWORD }).expect(200);
      await login(di.email, NEW_PASSWORD).expect(200);
      expect(await events(di.id)).toEqual([{ payload: { via: 'set' } }]);
      const notice = await catcher.to(di.email, PASSWORD_CHANGED_SUBJECT);
      expect(notice.text).toContain('A password was just added to your Sarati account');
    });

    it('never gives a password to an account that signs in through the identity provider, however recently it signed in', async () => {
      const eli = await person('set-follows-provider');
      await withoutPassword(db, eli.id, { issuer: ISSUER });
      const signedIn = await sessionFor(db, eli.id, SECRET_KEY, { via: { method: 'oidc', idp: ISSUER } });
      const res = await change(signedIn, { new_password: NEW_PASSWORD });
      expect({ status: res.status, code: res.body.code }).toEqual({
        status: 409,
        code: 'password_follows_provider',
      });
      expect(await hashOf(eli.id)).toBeNull();
      expect(await events(eli.id)).toEqual([]);
      await me(signedIn).expect(200);
    });

    it('refuses a new password that is too short or breached before it checks the current one', async () => {
      const ed = await person('change-weak');
      for (const [password, code] of [
        ['short', 'password_too_short'],
        ['x'.repeat(MAX_PASSWORD_LENGTH + 1), 'password_too_long'],
        [breachedPassword(), 'password_breached'],
      ]) {
        const res = await change(ed.session, {
          current_password: 'not-the-password',
          new_password: password!,
        });
        expect({ status: res.status, code: res.body.code }).toEqual({ status: 400, code });
      }
      expect((await db.query(`SELECT 1 FROM sign_in_failures`)).rows).toEqual([]);
    });

    it('takes a session only, never an API key', async () => {
      const fay = await person('change-key');
      const key = await insertApiKey(db, fay.id, fay.personalOrg);
      const res = await change(key, { current_password: fay.password, new_password: NEW_PASSWORD });
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 403, code: 'session_required' });
      const anonymous = await http()
        .post('/api/account/password')
        .send({ current_password: fay.password, new_password: NEW_PASSWORD });
      expect({ status: anonymous.status, cache: anonymous.headers['cache-control'] }).toEqual({
        status: 401,
        cache: 'no-store',
      });
      expect(await verifyPassword(fay.password, await hashOf(fay.id))).toBe(true);
    });

    it('writes nothing from a session another password change ended while it waited', async () => {
      const gil = await person('change-raced');
      const operatorPassword = await hashPassword('the-operator-set-this-one');
      const writer = new Client({ connectionString: databaseUrl });
      await writer.connect();
      try {
        await writer.query('BEGIN');
        const write = { hashedPassword: operatorPassword, via: 'operator', keepSessionId: null } as const;
        expect(
          await writePassword(sqlOverClient(writer), {
            ...write,
            userId: gil.id,
            secretKey: SECRET_KEY,
            openSignup: false,
          }),
        ).toEqual({ kept: null });
        const raced = change(gil.session, {
          current_password: gil.password,
          new_password: NEW_PASSWORD,
        }).then((res) => res);
        await lockWaiters(1);
        await writer.query('COMMIT');
        const res = await raced;
        expect({ status: res.status, code: res.body.code }).toEqual({ status: 401, code: 'session_ended' });
      } finally {
        await writer.end();
      }
      expect(await hashOf(gil.id)).toBe(operatorPassword);
    });

    it('holds the session that changes the password until it is written, so an ending of it by the id it had meanwhile waits and then ends nothing', async () => {
      const ivy = await person('change-holds-session');
      const other = await sessionFor(db, ivy.id, SECRET_KEY);
      const { sid } = JSON.parse(Buffer.from(ivy.session.split('.')[1]!, 'base64url').toString()) as {
        sid: string;
      };
      const held = holdQuery(/FROM auth_sessions kept WHERE/, 'after');
      const signOut = new Client({ connectionString: databaseUrl });
      await signOut.connect();
      try {
        const changing = change(ivy.session, {
          current_password: ivy.password,
          new_password: NEW_PASSWORD,
        }).then((res) => res);
        await reached(held.arrived, 'the change holding its session');
        const { pid } = (await signOut.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!;
        const signingOut = signOut.query(
          `UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'revoked' WHERE id = $1 AND revoked_at IS NULL`,
          [sid],
        );
        await backendWaiting(pid);
        held.release();
        const changed = await changing;
        expect(changed.status).toBe(200);
        expect((await signingOut).rowCount).toBe(0);
        await me(changed.body.token as string).expect(200);
      } finally {
        held.restore();
        await signOut.end();
      }
      expect(await verifyPassword(NEW_PASSWORD, await hashOf(ivy.id))).toBe(true);
      for (const ended of [ivy.session, other]) await me(ended).expect(401);
    });

    it('counts wrong re-verification passwords in the session that gave them, whose confirming the tenth pauses, refusing the right one while it stays signed in', async () => {
      const hal = await person('reverify-paused');
      for (let i = 0; i < 9; i++) {
        expect((await reverify(hal.session, 'not-the-password')).status).toBe(401);
      }
      for (const password of ['not-the-password', hal.password]) {
        expect((await reverify(hal.session, password).expect(429)).body.code).toBe('confirm_paused');
      }
      await me(hal.session).expect(200);
    });

    it('asks a connect of single sign-on for no password but a recent confirmation, whose wrong passwords pause confirming in that session, which then keeps the connect refused, and leave signing in alone', async () => {
      const kit = await person('link-paused');
      const stale = await sessionFor(db, kit.id, SECRET_KEY, { verifiedAgoMs: ELEVEN_MINUTES_MS });
      const linkStart = (password: string) =>
        http()
          .post('/api/auth/oidc/link/start')
          .set('Authorization', `Bearer ${stale}`)
          .send({ binding_hash: 'b'.repeat(43), current_password: password });
      const failures = async () =>
        (
          await db.query(
            `SELECT failures, paused_until > now() AS paused FROM sign_in_failures WHERE failures > 1`,
          )
        ).rows;
      for (let i = 0; i < 10; i++) {
        expect((await linkStart('not-the-password')).body.code).toBe('reauth_required');
      }
      expect(await failures()).toEqual([]);
      for (let i = 0; i < 9; i++) {
        expect((await reverify(stale, 'not-the-password')).body.code).toBe('invalid_credentials');
      }
      expect((await reverify(stale, 'not-the-password')).body.code).toBe('confirm_paused');
      expect(await failures()).toEqual([{ failures: 10, paused: true }]);
      expect((await reverify(stale, kit.password)).body.code).toBe('confirm_paused');
      const right = await linkStart(kit.password);
      expect({ status: right.status, code: right.body.code }).toEqual({
        status: 403,
        code: 'reauth_required',
      });
      await login(kit.email, kit.password).expect(200);
    });
  });

  describe('with passwords off', () => {
    let app: INestApplication;

    beforeAll(async () => {
      app = await bootApp(databaseUrl, { LOCAL_AUTH_ENABLED: 'false' });
    }, 30_000);

    afterAll(async () => {
      await app.close();
    });

    it('offers no password to change or add', async () => {
      const ivy = await person(`change-off-${randomBytes(2).toString('hex')}`);
      await withoutPassword(db, ivy.id, { issuer: ISSUER });
      const session = await sessionFor(db, ivy.id, SECRET_KEY, { via: { method: 'oidc', idp: ISSUER } });
      const res = await request(app.getHttpServer())
        .post('/api/account/password')
        .set('Authorization', `Bearer ${session}`)
        .send({ new_password: NEW_PASSWORD })
        .expect(404);
      expect(res.body.code).toBe('local_auth_disabled');
    });
  });
});

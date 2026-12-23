import { execFile } from 'node:child_process';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import type request from 'supertest';
import { DataSource } from 'typeorm';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { markDeletion } from '../src/accounts/account-deletion.sql';
import { ADMISSION_LOCK_SPACE } from '../src/database/advisory-lock-spaces';
import { secondFactorKeyOf } from '../src/auth/local/sign-in-failures';
import { sweepTwoStepSetUps } from '../src/auth/two-step/second-factors';
import { sqlOver, sqlOverClient } from '../src/database/sql-port';
import { insertAccount, sessionFor, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { lockProbes, pause, reached } from './support/lock-probes';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { OidcBrowser } from './support/oidc-browser';
import { type RealIdp, startRealIdp } from './support/oidc-idp';
import { RESET_CODE_SUBJECT } from './support/passwords';
import { THIS_SERVICE } from './support/service-process';
import { codeIn } from './support/sign-up';
import {
  FRONTEND_URL,
  REDIRECT_URI,
  SSO_SECRET_KEY,
  bootSsoApp,
  clientAddress,
  from,
  newBinding,
  snapshotEnv,
} from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';
import { stepNow, totpAt, totpNow, wrongTotpNow } from './support/totp';

const STEP_KEYS = ['expires_at', 'expires_in', 'second_factor_required', 'second_factor_token'];
const SAME_SITE = { 'Sec-Fetch-Site': 'same-origin' };
const ON_SUBJECT = 'Two-step verification is on for your Sarati account';
const OFF_SUBJECT = 'Two-step verification is off for your Sarati account';
const CODES_SUBJECT = 'New backup codes for your Sarati account';
const PAUSED_SUBJECT = 'Two-step verification for your Sarati account is paused';
const SESSION_PAUSED_SUBJECT =
  'Too many wrong two-step verification codes on a device signed in to your Sarati account';

/** Statements a request waits at, as `pg_stat_activity` shows them: spending an authenticator code or a backup code, the admission lock, ending one session, signing out every other device, and a second step's account row. */
const SPENDING_TOTP = '%UPDATE user_totp SET last_step%';
const SPENDING_BACKUP = '%UPDATE user_backup_codes SET used_at%';
const ADMISSION = '%pg_advisory_xact_lock%';
const ENDING_ONE = '%UPDATE auth_sessions s SET revoked_at = now(), revoked_reason = $3%';
const SIGNING_OUT_OTHERS = 'SELECT 1 FROM users u WHERE u.id = $1 FOR NO KEY UPDATE';
const STEP_ACCOUNT = [
  '%FROM users u WHERE u.id = $1%FOR SHARE%',
  '%FROM users u WHERE u.id = $1%FOR NO KEY UPDATE%',
];
/** The statement a writer holds the session it keeps with. */
const KEPT_SESSION = /FROM auth_sessions kept WHERE/;

interface Enrolled {
  secret: string;
  backupCodes: string[];
  /** The access token of the session that turned it on, under its new id. */
  session: string;
}

const setCookieOf = (res: request.Response): string[] =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).filter((c) => c.startsWith('sarati_refresh='));

/** Two-step verification: an account with it on gets a session only through its second factor (constitution row 33). */
describe('two-step verification (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let idp: RealIdp;
  let catcher: MailCatcher;
  let databaseUrl: string;
  let restoreEnv: () => void;
  const idpAccounts: Record<string, { email: string; email_verified: boolean; name: string }> = {};

  const probes = lockProbes(
    () => app,
    () => db,
  );
  const person = (label: string): Promise<Account> => insertAccount(db, label, SSO_SECRET_KEY);
  const as = (token: string, req: request.Test): request.Test => req.set('Authorization', `Bearer ${token}`);
  const login = (who: { email: string; password: string }, address = clientAddress()): request.Test =>
    from(app, address).post('/api/auth/local/login').send({ email: who.email, password: who.password });
  const secondFactor = (token: string, factor: { totp: string } | { backup_code: string }): request.Test =>
    from(app)
      .post('/api/auth/session/second-factor')
      .send({ second_factor_token: token, ...factor });
  const me = (token: string): request.Test => as(token, from(app).get('/api/auth/me'));

  // A step a later code can prove: no sleeping across a 30-second step, the last one proven is moved back instead.
  const freshStep = (userId: string): Promise<unknown> =>
    db.query(`UPDATE user_totp SET last_step = $2 WHERE user_id = $1`, [userId, stepNow() - 2]);

  const enrol = async (userId: string, token: string): Promise<Enrolled> => {
    const started = await as(token, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
    const secret = started.body.secret as string;
    const confirmed = await as(token, from(app).post('/api/account/two-step/totp/confirm'))
      .send({ code: totpNow(secret) })
      .expect(200);
    await freshStep(userId);
    return {
      secret,
      backupCodes: confirmed.body.backup_codes as string[],
      session: confirmed.body.token as string,
    };
  };

  /** The pid of a request of this suite, none of `seen`, once it waits on a lock at a statement like one of `statements`; null if `until` settles first. */
  const waiterAt = async (
    statements: string[],
    seen: number[] = [],
    until?: Promise<unknown>,
  ): Promise<number | null> => {
    let settled = false;
    void until?.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (let i = 0; i < 200 && !settled; i++) {
      const { rows } = await db.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE ANY($1::text[]) AND NOT pid = ANY($2::int[])`,
        [statements, seen],
      );
      if (rows[0]) return rows[0].pid;
      await pause(25);
    }
    if (settled) return null;
    throw new Error(`no request waited at ${statements.join(' or ')}`);
  };

  /** Resolves once `count` requests of this suite wait on a lock at `statement`. */
  const waitingAt = async (statement: string, count: number): Promise<void> => {
    const seen: number[] = [];
    while (seen.length < count) seen.push((await waiterAt([statement], seen))!);
  };

  /** Resolves once the backend `pid` waits on a lock. */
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

  /** A transaction of its own on the suite's database, holding `lock` until `work` is done. */
  const holding = async <T>(lock: { sql: string; params: unknown[] }, work: () => Promise<T>): Promise<T> => {
    const side = new Client({ connectionString: databaseUrl });
    await side.connect();
    try {
      await side.query('BEGIN');
      await side.query(lock.sql, lock.params);
      return await work();
    } finally {
      await side.query('ROLLBACK').catch(() => undefined);
      await side.end();
    }
  };

  const confirm = (token: string, code: string): request.Test =>
    as(token, from(app).post('/api/account/two-step/totp/confirm')).send({ code });
  const turnOff = (token: string, body: Record<string, string> = {}): request.Test =>
    as(token, from(app).delete('/api/account/two-step')).send(body);
  const factorRows = async (userId: string): Promise<{ totp: number; codes: number }> => {
    const { rows } = await db.query<{ totp: number; codes: number }>(
      `SELECT (SELECT count(*)::int FROM user_totp WHERE user_id = $1) AS totp,
              (SELECT count(*)::int FROM user_backup_codes WHERE user_id = $1) AS codes`,
      [userId],
    );
    return rows[0]!;
  };
  const sidOf = (token: string): string =>
    (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sid: string }).sid;
  const endedAs = async (token: string): Promise<string | null> =>
    (
      await db.query<{ reason: string | null }>(
        `SELECT revoked_reason AS reason FROM auth_sessions WHERE id = $1`,
        [sidOf(token)],
      )
    ).rows[0]!.reason;
  const verifiedAt = async (token: string): Promise<number> => {
    const { rows } = await db.query<{ at: Date }>(
      `SELECT authenticated_at AS at FROM auth_sessions WHERE id = $1`,
      [sidOf(token)],
    );
    return rows[0]!.at.getTime();
  };

  const stepOf = (res: request.Response): string => {
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(STEP_KEYS);
    expect(setCookieOf(res)).toEqual([]);
    return res.body.second_factor_token as string;
  };

  const oidcSignIn = async (
    login: string,
    extra: Record<string, unknown> = {},
    on: INestApplication = app,
  ): Promise<request.Response> => {
    const address = clientAddress();
    const { binding, bindingHash } = newBinding();
    const started = await from(on, address)
      .post('/api/auth/oidc/start')
      .send({ binding_hash: bindingHash, ...extra })
      .expect(200);
    const callback = await new OidcBrowser().authorize(
      started.body.authorize_url as string,
      REDIRECT_URI,
      login,
    );
    return from(on, address)
      .post('/api/auth/oidc/complete')
      .send({ code: callback.code, state: callback.state, binding, iss: callback.iss });
  };

  const oidcSessionOf = async (login: string): Promise<request.Response> => {
    const res = await oidcSignIn(login);
    expect([res.status, res.body.code]).toEqual([200, undefined]);
    return res;
  };

  const idpPerson = (login: string, email: string): void => {
    idpAccounts[login] = { email, email_verified: true, name: login };
    idp.setAccounts(idpAccounts);
  };

  const mailEnv = (): Record<string, string> => ({
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(catcher.port),
    EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
  });
  const resetCli = (
    args: string[],
    env: Record<string, string> = {},
  ): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', 'src/scripts/reset-two-step.cli.ts', ...args],
        {
          cwd: THIS_SERVICE,
          env: {
            PATH: process.env.PATH,
            DATABASE_URL: databaseUrl,
            SECRET_KEY: SSO_SECRET_KEY,
            FRONTEND_URL,
            ...env,
          },
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number((error as { code?: number }).code ?? 1) : 0,
            out: stdout + stderr,
          }),
      );
    });

  /** Connects the single sign-on identity `subject`, its provider confirming an address other than the account's, to `account`. */
  const connectSso = async (account: Account, subject: string): Promise<void> => {
    idpPerson(subject, `${subject}@elsewhere.e2e.local`);
    await db.query(
      `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
      [account.id, idp.issuer, subject, `${subject}@elsewhere.e2e.local`],
    );
  };

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    catcher = await startMailCatcher();
    idp = await startRealIdp({ redirectUri: REDIRECT_URI, accounts: {} });
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    app = await bootSsoApp(databaseUrl, {
      LOCAL_AUTH_ENABLED: 'true',
      OIDC_ISSUER: idp.issuer,
      OIDC_CLIENT_ID: idp.clientId,
      OIDC_CLIENT_SECRET: idp.clientSecret,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(catcher.port),
      EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
    });
    jest.spyOn(app.get(AccountDeletionService), 'sweep').mockResolvedValue();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await idp?.stop();
    await catcher?.close();
    restoreEnv();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('computes the RFC 6238 codes its own authenticator would, apart from the service', () => {
    const rfc = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(
      [1, 37037036, 37037037, 41152263, 66666666, 666666666].map((step) => totpAt(rfc, step, 8)),
    ).toEqual(['94287082', '07081804', '14050471', '89005924', '69279037', '65353130']);
  });

  it('turns on only for a recent session with its first code, keeps the secret sealed, shows ten backup codes once and ends every other session', async () => {
    const ada = await person('ada');
    const other = await sessionFor(db, ada.id, SSO_SECRET_KEY);
    const aged = await sessionFor(db, ada.id, SSO_SECRET_KEY, { verifiedAgoMs: 11 * 60_000 });
    expect(
      (await as(aged, from(app).post('/api/account/two-step/totp')).send({}).expect(403)).body.code,
    ).toBe('reauth_required');

    const started = await as(ada.session, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
    expect(started.headers['cache-control']).toBe('no-store');
    const secret = started.body.secret as string;
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(started.body.otpauth_uri).toBe(
      `otpauth://totp/${encodeURIComponent('Sarati (127.0.0.1)')}:${encodeURIComponent(ada.email)}?secret=${secret}` +
        `&issuer=${encodeURIComponent('Sarati (127.0.0.1)')}&algorithm=SHA1&digits=6&period=30`,
    );
    const [sealed] = (await db.query(`SELECT secret_enc FROM user_totp WHERE user_id = $1`, [ada.id])).rows;
    expect(sealed.secret_enc).not.toContain(secret);
    expect(sealed.secret_enc).toMatch(/^gAAAAA/);
    expect((await me(ada.session).expect(200)).body.sign_in.two_step).toEqual({
      on: false,
      backup_codes_left: 0,
    });

    const confirm = (code: string, session = ada.session) =>
      as(session, from(app).post('/api/account/two-step/totp/confirm')).send({ code });
    const wrong = wrongTotpNow(secret);
    expect((await confirm(wrong).expect(400)).body.code).toBe('code_invalid');
    const confirmed = await confirm(totpNow(secret)).expect(200);
    const codes = confirmed.body.backup_codes as string[];
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    const session = confirmed.body.token as string;
    expect((await confirm(totpNow(secret), session).expect(409)).body.code).toBe('two_step_already_on');
    expect(
      (await as(session, from(app).post('/api/account/two-step/totp')).send({}).expect(409)).body.code,
    ).toBe('two_step_already_on');

    expect((await me(session).expect(200)).body.sign_in.two_step).toEqual({
      on: true,
      backup_codes_left: 10,
    });
    expect((await me(other).expect(401)).body.code).toBe('token_rejected');
    const ended = await db.query(
      `SELECT revoked_reason FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NOT NULL`,
      [ada.id],
    );
    expect(ended.rows.map((r) => r.revoked_reason)).toEqual(['others_revoked', 'others_revoked']);
    const events = await db.query(
      `SELECT type, payload::text AS payload FROM domain_events WHERE subject_id = $1 AND type LIKE 'user.two_step%'`,
      [ada.id],
    );
    expect(events.rows).toEqual([{ type: 'user.two_step_enabled', payload: '{}' }]);
  });

  it('answers a password sign-in of an enrolled account with a step no guard, refresh or me accepts, and its code with a session', async () => {
    const bo = await person('bo');
    const { secret, session } = await enrol(bo.id, bo.session);
    const token = stepOf(await login(bo));

    expect((await me(token).expect(401)).body.code).toBe('token_rejected');
    const refreshed = await from(app)
      .post('/api/auth/session/refresh')
      .set(SAME_SITE)
      .set('Cookie', `sarati_refresh=${token}`)
      .expect(401);
    expect(refreshed.body.code).toBe('session_ended');
    expect(
      (await db.query(`SELECT state FROM auth_sessions WHERE id = $1`, [token.split('.')[0]])).rows,
    ).toEqual([{ state: 'pending_second_factor' }]);
    const listed = await as(session, from(app).get('/api/account/sessions')).expect(200);
    expect(listed.body.map((s: { id: string }) => s.id)).not.toContain(token.split('.')[0]);

    const code = totpNow(secret);
    const granted = await secondFactor(token, { totp: code }).expect(200);
    expect(granted.headers['cache-control']).toBe('no-store');
    expect(Object.keys(granted.body).sort()).toEqual(['expires_at', 'session_expires_at', 'token', 'user']);
    expect(granted.body.user).toEqual({ id: bo.id, email: bo.email, name: bo.name });
    expect(setCookieOf(granted)).toHaveLength(1);
    expect((await me(granted.body.token as string).expect(200)).body.user.id).toBe(bo.id);

    expect((await secondFactor(token, { totp: code }).expect(400)).body.code).toBe('second_factor_expired');
    const replayed = await secondFactor(stepOf(await login(bo)), { totp: code }).expect(400);
    expect(replayed.body).toMatchObject({ code: 'code_invalid', attempts_left: 4 });
    expect(
      (await secondFactor(`${token.split('.')[0]}.short`, { totp: '123456' }).expect(400)).body.code,
    ).toBe('second_factor_expired');
    expect((await secondFactor(token, {} as { totp: string }).expect(400)).body.code).toBe(
      'reverify_one_method',
    );
  });

  it('proves one authenticator code once when two steps spend it at the same moment', async () => {
    const who = await person('race');
    const { secret } = await enrol(who.id, who.session);
    const steps = [stepOf(await login(who)), stepOf(await login(who))];
    const answers = await holding(
      { sql: 'SELECT 1 FROM user_totp WHERE user_id = $1 FOR UPDATE', params: [who.id] },
      async () => {
        const code = totpNow(secret);
        const spent = steps.map((token) => secondFactor(token, { totp: code }).then((res) => res));
        await waitingAt(SPENDING_TOTP, 2);
        return spent;
      },
    );
    expect((await Promise.all(answers)).map((res) => [res.status, res.body.code]).sort()).toEqual([
      [200, undefined],
      [400, 'code_invalid'],
    ]);
  });

  it('spends one backup code once when two steps give it at the same moment', async () => {
    const who = await person('backup-race');
    const { backupCodes, session } = await enrol(who.id, who.session);
    const steps = [stepOf(await login(who)), stepOf(await login(who))];
    const answers = await holding(
      { sql: 'SELECT 1 FROM user_backup_codes WHERE user_id = $1 FOR UPDATE', params: [who.id] },
      async () => {
        const spent = steps.map((token) =>
          secondFactor(token, { backup_code: backupCodes[0]! }).then((res) => res),
        );
        await waitingAt(SPENDING_BACKUP, 2);
        return spent;
      },
    );
    expect((await Promise.all(answers)).map((res) => [res.status, res.body.code]).sort()).toEqual([
      [200, undefined],
      [400, 'code_invalid'],
    ]);
    const { rows } = await db.query(
      `SELECT count(*)::int AS spent FROM user_backup_codes WHERE user_id = $1 AND used_at IS NOT NULL`,
      [who.id],
    );
    expect(rows).toEqual([{ spent: 1 }]);
    expect((await me(session).expect(200)).body.sign_in.two_step).toEqual({
      on: true,
      backup_codes_left: 9,
    });
  });

  it('answers a reset completion and a single sign-on of an enrolled account with a step, and a backup code works there once', async () => {
    const cy = await person('cy');
    const { backupCodes } = await enrol(cy.id, cy.session);
    const requested = await from(app)
      .post('/api/auth/local/password-reset')
      .send({ email: cy.email })
      .expect(202);
    const code = codeIn(await catcher.to(cy.email, RESET_CODE_SUBJECT));
    const reset = await from(app).post('/api/auth/local/password-reset/complete').send({
      challenge_id: requested.body.challenge_id,
      code,
      new_password: 'a-new-long-enough-passphrase',
    });
    const step = stepOf(reset);
    const asSession = await db.query(
      `SELECT 1 FROM domain_events WHERE type = 'user.signed_in' AND subject_id = $1`,
      [cy.id],
    );
    expect(asSession.rowCount).toBe(0);
    const spent = backupCodes[0]!;
    await secondFactor(step, { backup_code: spent.toLowerCase().replace(/-/g, ' ') }).expect(200);
    const again = stepOf(await login({ email: cy.email, password: 'a-new-long-enough-passphrase' }));
    expect((await secondFactor(again, { backup_code: spent }).expect(400)).body.code).toBe('code_invalid');
    const granted = await secondFactor(again, { backup_code: backupCodes[1]! }).expect(200);
    expect((await me(granted.body.token as string).expect(200)).body.sign_in.two_step).toEqual({
      on: true,
      backup_codes_left: 8,
    });

    idpPerson('sub-dee', 'dee@e2e.local');
    const made = await oidcSessionOf('sub-dee');
    const dee = made.body.user.id as string;
    const { secret } = await enrol(dee, made.body.token as string);
    const sso = stepOf(await oidcSignIn('sub-dee'));
    const ssoGrant = await secondFactor(sso, { totp: totpNow(secret) }).expect(200);
    expect(ssoGrant.body.user.id).toBe(dee);
    const seen = await db.query(`SELECT last_login_at FROM user_identities WHERE user_id = $1`, [dee]);
    expect(seen.rows[0].last_login_at).not.toBeNull();
  });

  it('carries a single sign-on step’s invite and address to its second factor, and does neither for a step never passed', async () => {
    const owner = await person('owner');
    const org = await as(owner.session, from(app).post('/api/orgs'))
      .send({ name: 'Two-step team' })
      .expect(201);
    const orgId = org.body.id as string;
    idpPerson('sub-eve', 'eve@e2e.local');
    const made = await oidcSessionOf('sub-eve');
    const eve = made.body.user.id as string;
    const { secret } = await enrol(eve, made.body.token as string);
    const invite = await as(owner.session, from(app).post(`/api/orgs/${orgId}/invites`))
      .send({ email: 'eve.moved@e2e.local' })
      .expect(201);
    const member = async () =>
      (await db.query(`SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2`, [orgId, eve])).rowCount;
    const address = async () =>
      (await db.query(`SELECT email FROM users WHERE id = $1`, [eve])).rows[0].email;

    idpPerson('sub-eve', 'eve.moved@e2e.local');
    const abandoned = stepOf(await oidcSignIn('sub-eve', { invite_token: invite.body.token }));
    expect([await member(), await address()]).toEqual([0, 'eve@e2e.local']);
    expect(
      (
        await db.query(`SELECT pending_invite, pending_address FROM auth_sessions WHERE id = $1`, [
          abandoned.split('.')[0],
        ])
      ).rows,
    ).toEqual([{ pending_invite: invite.body.token, pending_address: 'eve.moved@e2e.local' }]);

    const step = stepOf(await oidcSignIn('sub-eve', { invite_token: invite.body.token }));
    const granted = await secondFactor(step, { totp: totpNow(secret) });
    expect([granted.status, granted.body.code]).toEqual([200, undefined]);
    expect(granted.body.joined_org_id).toBe(orgId);
    expect(granted.body.user.email).toBe('eve.moved@e2e.local');
    expect([await member(), await address()]).toEqual([1, 'eve.moved@e2e.local']);
    expect(
      (
        await db.query(`SELECT pending_invite, pending_address FROM auth_sessions WHERE id = $1`, [
          step.split('.')[0],
        ])
      ).rows,
    ).toEqual([{ pending_invite: null, pending_address: null }]);
  });

  it('counts wrong codes per account, five a step, and neither a correct password nor a password reset clears that count', async () => {
    const fay = await person('fay');
    const { secret } = await enrol(fay.id, fay.session);
    const wrong = wrongTotpNow(secret);
    const first = stepOf(await login(fay));
    const answers = [];
    for (let i = 0; i < 6; i++) answers.push((await secondFactor(first, { totp: wrong })).body);
    expect(answers.map((a) => [a.code, a.attempts_left])).toEqual([
      ['code_invalid', 4],
      ['code_invalid', 3],
      ['code_invalid', 2],
      ['code_invalid', 1],
      ['code_invalid', 0],
      ['second_factor_expired', undefined],
    ]);

    const requested = await from(app)
      .post('/api/auth/local/password-reset')
      .send({ email: fay.email })
      .expect(202);
    const reset = await from(app)
      .post('/api/auth/local/password-reset/complete')
      .send({
        challenge_id: requested.body.challenge_id,
        code: codeIn(await catcher.to(fay.email, RESET_CODE_SUBJECT)),
        new_password: 'fay-reset-to-a-long-enough-passphrase',
      });
    const second = stepOf(reset);
    const more = [];
    for (let i = 0; i < 4; i++) more.push((await secondFactor(second, { totp: wrong })).body.attempts_left);
    expect(more).toEqual([4, 3, 2, 1]);
    const pausing = await secondFactor(second, { totp: wrong }).expect(429);
    expect([pausing.body.code, pausing.body.retry_after_s, pausing.body.attempts_left]).toEqual([
      'two_step_paused',
      3600,
      undefined,
    ]);
    expect(pausing.headers['retry-after']).toBe('3600');
    const paused = await secondFactor(
      stepOf(await login({ email: fay.email, password: 'fay-reset-to-a-long-enough-passphrase' })),
      { totp: totpNow(secret) },
    ).expect(429);
    expect(paused.body.code).toBe('two_step_paused');
    expect(paused.body.retry_after_s).toBeGreaterThan(3500);
    expect(paused.headers['retry-after']).toBe(String(paused.body.retry_after_s));
    const notice = await catcher.to(fay.email, PAUSED_SUBJECT);
    expect(notice.text).toContain('no code is accepted for 60 minutes');
    expect(notice.text).not.toContain(wrong);
  });

  it('takes an enrolled account’s single sign-on to its code step while its address’s password sign-in is paused', async () => {
    idpPerson('sub-gus', 'gus@e2e.local');
    const made = await oidcSessionOf('sub-gus');
    const { secret } = await enrol(made.body.user.id as string, made.body.token as string);
    for (let i = 0; i < 10; i++) await login({ email: 'gus@e2e.local', password: `wrong-${i}` }).expect(401);
    const step = stepOf(await oidcSignIn('sub-gus'));
    await secondFactor(step, { totp: totpNow(secret) }).expect(200);
  });

  it('confirms it is you by a code once enrolled, never by a password or provider, and the change of password then needs it too', async () => {
    const hal = await person('hal');
    const { secret, backupCodes } = await enrol(hal.id, hal.session);
    const aged = await sessionFor(db, hal.id, SSO_SECRET_KEY, { verifiedAgoMs: 11 * 60_000 });
    const reverify = (body: Record<string, string>) =>
      as(aged, from(app).post('/api/auth/session/reverify')).send(body);

    expect((await reverify({ password: hal.password }).expect(409)).body.code).toBe(
      'reverify_with_second_factor',
    );
    expect((await reverify({ password: hal.password, totp: '123456' }).expect(400)).body.code).toBe(
      'reverify_one_method',
    );
    expect((await reverify({}).expect(400)).body.code).toBe('reverify_one_method');
    idpPerson('sub-hal', 'hal.sso@e2e.local');
    const made = await oidcSessionOf('sub-hal');
    await enrol(made.body.user.id as string, made.body.token as string);
    const ssoAged = await sessionFor(db, made.body.user.id as string, SSO_SECRET_KEY, {
      verifiedAgoMs: 11 * 60_000,
    });
    const started = await as(ssoAged, from(app).post('/api/auth/oidc/reverify/start'))
      .send({ binding_hash: newBinding().bindingHash })
      .expect(409);
    expect(started.body.code).toBe('reverify_with_second_factor');
    const change = (token: string) =>
      as(token, from(app).post('/api/account/password')).send({
        current_password: hal.password,
        new_password: 'another-long-enough-passphrase',
      });
    expect((await change(aged).expect(403)).body.code).toBe('reauth_required');

    const before = await verifiedAt(aged);
    const totp = totpNow(secret);
    const stamped = await reverify({ totp }).expect(200);
    expect(await verifiedAt(aged)).toBeGreaterThan(before);
    expect(setCookieOf(stamped)).toHaveLength(1);
    expect((await reverify({ totp }).expect(400)).body.code).toBe('code_invalid');
    await reverify({ backup_code: backupCodes[0]! }).expect(200);
    await change(stamped.body.token as string).expect(200);
  });

  it('answers the wrong code that pauses confirming it’s you in a session with that pause, and emails the account', async () => {
    const pam = await person('pam');
    const { secret } = await enrol(pam.id, pam.session);
    const aged = await sessionFor(db, pam.id, SSO_SECRET_KEY, { verifiedAgoMs: 11 * 60_000 });
    const reverify = (totp: string, session = aged) =>
      as(session, from(app).post('/api/auth/session/reverify')).send({ totp });
    const wrong = wrongTotpNow(secret);
    const left = [];
    for (let i = 0; i < 9; i++) left.push((await reverify(wrong).expect(400)).body.attempts_left);
    expect(left).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);

    const pausing = await reverify(wrong).expect(429);
    expect([pausing.body.code, pausing.body.retry_after_s]).toEqual(['confirm_paused', 3600]);
    expect(pausing.headers['retry-after']).toBe('3600');
    await reverify(totpNow(secret), await sessionFor(db, pam.id, SSO_SECRET_KEY)).expect(200);
    expect((await catcher.to(pam.email, SESSION_PAUSED_SUBJECT)).text).toContain(
      "that device can't confirm it's you for 60 minutes",
    );
  });

  it('refuses a provider confirmation begun before two-step turned on and finished after, stamping nothing', async () => {
    idpPerson('sub-uri', 'uri@e2e.local');
    const made = await oidcSessionOf('sub-uri');
    const token = made.body.token as string;
    const address = clientAddress();
    const { binding, bindingHash } = newBinding();
    const started = await as(token, from(app, address).post('/api/auth/oidc/reverify/start'))
      .send({ binding_hash: bindingHash })
      .expect(200);
    const { session } = await enrol(made.body.user.id as string, token);
    const before = await verifiedAt(session);

    const callback = await new OidcBrowser().authorize(
      started.body.authorize_url as string,
      REDIRECT_URI,
      'sub-uri',
    );
    const refused = await as(session, from(app, address).post('/api/auth/oidc/reverify/complete')).send({
      code: callback.code,
      state: callback.state,
      binding,
      iss: callback.iss,
    });
    expect([refused.status, refused.body.code, refused.body.token]).toEqual([
      409,
      'reverify_with_second_factor',
      undefined,
    ]);
    expect(setCookieOf(refused)).toEqual([]);
    expect(await verifiedAt(session)).toBe(before);
  });

  it('keeps no answer that shows a secret under an Idempotency-Key, and refuses its replay rather than show it again', async () => {
    const vee = await person('vee');
    const keyed = (key: string, req: request.Test): request.Test =>
      as(vee.session, req).set('Idempotency-Key', key);
    const totpStart = () => keyed('vee-start', from(app).post('/api/account/two-step/totp')).send({});
    const { secret } = (await totpStart().expect(200)).body as { secret: string };
    const totpConfirm = () =>
      keyed('vee-confirm', from(app).post('/api/account/two-step/totp/confirm')).send({
        code: totpNow(secret),
      });
    const turnedOn = (await totpConfirm().expect(200)).body as { backup_codes: string[]; token: string };
    const codes = turnedOn.backup_codes;
    vee.session = turnedOn.token;
    await freshStep(vee.id);
    const regenerate = () =>
      keyed('vee-codes', from(app).post('/api/account/two-step/backup-codes')).send({
        backup_code: codes[0]!,
      });
    const fresh = (await regenerate().expect(200)).body.backup_codes as string[];
    const createKey = () =>
      keyed('vee-key', from(app).post('/api/api-keys')).send({ name: 'vee', scopes: ['workflow:read'] });
    const apiKey = (await createKey().expect(201)).body.key as string;
    const reverify = () =>
      keyed('vee-reverify', from(app).post('/api/auth/session/reverify')).send({ totp: totpNow(secret) });
    const access = (await reverify().expect(200)).body.token as string;

    idpPerson('sub-wes', 'wes@e2e.local');
    const wes = await oidcSessionOf('sub-wes');
    const address = clientAddress();
    const { binding, bindingHash } = newBinding();
    const asWes = (req: request.Test): request.Test => as(wes.body.token as string, req);
    const begun = await asWes(from(app, address).post('/api/auth/oidc/reverify/start'))
      .send({ binding_hash: bindingHash })
      .expect(200);
    const callback = await new OidcBrowser().authorize(
      begun.body.authorize_url as string,
      REDIRECT_URI,
      'sub-wes',
    );
    const providerReverify = () =>
      asWes(from(app, address).post('/api/auth/oidc/reverify/complete'))
        .set('Idempotency-Key', 'wes-reverify')
        .send({ code: callback.code, state: callback.state, binding, iss: callback.iss });
    const confirmed = await providerReverify().expect(200);
    expect(setCookieOf(confirmed)).toHaveLength(1);
    const providerAccess = confirmed.body.token as string;

    const { rows } = await db.query<{ path: string; status_code: number; body: string }>(
      `SELECT path, status_code, response_body::text AS body FROM idempotency_keys
        WHERE user_id = ANY($1::uuid[]) ORDER BY created_at`,
      [[vee.id, wes.body.user.id as string]],
    );
    expect(
      rows.map((row) => [row.path, row.status_code, (JSON.parse(row.body) as { code: string }).code]),
    ).toEqual(
      [
        '/api/account/two-step/totp',
        '/api/account/two-step/totp/confirm',
        '/api/account/two-step/backup-codes',
        '/api/api-keys',
        '/api/auth/session/reverify',
        '/api/auth/oidc/reverify/complete',
      ].map((path) => [path, 409, 'answer_shown_once']),
    );
    const kept = rows.map((row) => row.body).join('');
    for (const shown of [secret, ...codes, turnedOn.token, ...fresh, apiKey, access, providerAccess]) {
      expect(kept).not.toContain(shown);
    }

    for (const replay of [totpStart, totpConfirm, regenerate, createKey, reverify, providerReverify]) {
      const refused = await replay().expect(409);
      expect(refused.body.code).toBe('answer_shown_once');
      expect(JSON.stringify(refused.body)).not.toMatch(/backup_codes|secret|token|"key"/);
      expect(setCookieOf(refused)).toEqual([]);
    }
    expect(
      (await db.query(`SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1`, [vee.id])).rows,
    ).toEqual([{ n: 1 }]);
  });

  it('makes new backup codes and turns off only by a code, after which a sign-in is a session again', async () => {
    const ivy = await person('ivy');
    const { secret, backupCodes, session } = await enrol(ivy.id, ivy.session);
    const regenerate = (body: Record<string, string>) =>
      as(session, from(app).post('/api/account/two-step/backup-codes')).send(body);
    expect((await regenerate({}).expect(400)).body.code).toBe('reverify_one_method');
    expect((await regenerate({ backup_code: 'AAAA-AAAA-AAAA-AAAA' }).expect(400)).body).toMatchObject({
      code: 'code_invalid',
      attempts_left: 9,
    });
    const fresh = (await regenerate({ backup_code: backupCodes[0]! }).expect(200)).body
      .backup_codes as string[];
    expect(fresh).toHaveLength(10);
    expect(fresh).not.toContain(backupCodes[1]);
    const step = stepOf(await login(ivy));
    expect((await secondFactor(step, { backup_code: backupCodes[1]! }).expect(400)).body.code).toBe(
      'code_invalid',
    );
    await secondFactor(step, { backup_code: fresh[0]! }).expect(200);

    const key = await insertApiKey(db, ivy.id, ivy.personalOrg);
    expect(
      (await as(key, from(app).delete('/api/account/two-step')).send({ totp: '000000' }).expect(403)).body
        .code,
    ).toBe('session_required');
    await as(session, from(app).delete('/api/account/two-step'))
      .send({ totp: totpNow(secret) })
      .expect(204);
    expect(
      (await db.query(`SELECT count(*)::int AS n FROM user_backup_codes WHERE user_id = $1`, [ivy.id])).rows,
    ).toEqual([{ n: 0 }]);
    expect(Object.keys((await login(ivy).expect(200)).body)).toContain('token');
    expect(
      (await as(session, from(app).delete('/api/account/two-step')).send({ totp: '000000' }).expect(409)).body
        .code,
    ).toBe('two_step_off');
    const events = await db.query(
      `SELECT type, payload FROM domain_events WHERE subject_id = $1 AND type LIKE 'user.%' AND type <> 'user.two_step_enabled'
        ORDER BY created_at`,
      [ivy.id],
    );
    const signedIn = (second_factor: string | null) => ({
      type: 'user.signed_in',
      payload: { method: 'password', issuer: null, second_factor, signed_in_at: expect.any(String) },
    });
    expect(events.rows).toEqual([
      { type: 'user.backup_codes_regenerated', payload: {} },
      signedIn('backup_code'),
      { type: 'user.two_step_disabled', payload: { via: 'user' } },
      signedIn(null),
    ]);
  });

  it('emails a confirmed address when two-step turns on, gets new backup codes and turns off, and nothing to one never confirmed', async () => {
    const kai = await person('kai');
    const { secret, backupCodes, session } = await enrol(kai.id, kai.session);
    const on = await catcher.to(kai.email, ON_SUBJECT);
    expect(on.text).toContain('Every other device signed in to the account was signed out.');
    expect(on.text).not.toContain(secret);
    const fresh = await as(session, from(app).post('/api/account/two-step/backup-codes'))
      .send({ backup_code: backupCodes[0]! })
      .expect(200);
    const codes = await catcher.to(kai.email, CODES_SUBJECT);
    expect(codes.text).toContain('the old ones no longer work');
    for (const code of fresh.body.backup_codes as string[]) expect(codes.text).not.toContain(code);
    await turnOff(session, { totp: totpNow(secret) }).expect(204);
    expect((await catcher.to(kai.email, OFF_SUBJECT)).text).toContain("from the account's settings");

    const lou = await person('lou');
    await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [lou.id]);
    await enrol(lou.id, lou.session);
    await expect(catcher.to(lou.email, ON_SUBJECT, 1_000)).rejects.toThrow('reached the mail catcher');
  });

  it('emails an address an invite vouched for, while no account has confirmed it, when two-step turns on, pauses or is turned off by the operator; and emails an overridden one, or a Clerk placeholder, none of these', async () => {
    const actOn = async (account: Account, subject: string): Promise<string> => {
      await connectSso(account, subject);
      const { secret } = await enrol(account.id, account.session);
      await db.query(
        `INSERT INTO sign_in_failures (key_hash, failures, window_started_at) VALUES ($1, 9, now())`,
        [secondFactorKeyOf(SSO_SECRET_KEY, account.id)],
      );
      const pausing = await secondFactor(stepOf(await oidcSignIn(subject)), { totp: wrongTotpNow(secret) });
      expect([pausing.status, pausing.body.code]).toEqual([429, 'two_step_paused']);
      const reset = await resetCli([account.id], mailEnv());
      expect(reset.code).toBe(0);
      return reset.out;
    };

    const vouched = await insertAccount(db, 'vouched-notices', SSO_SECRET_KEY, { vouched: true });
    expect(await actOn(vouched, 'sub-vouched-notices')).toContain('They were emailed that it is off.');
    for (const subject of [ON_SUBJECT, PAUSED_SUBJECT, OFF_SUBJECT]) await catcher.to(vouched.email, subject);

    const overridden = await insertAccount(db, 'overridden-notices', SSO_SECRET_KEY, { vouched: true });
    await insertAccount(db, 'overriding-notices', SSO_SECRET_KEY, { email: overridden.email });
    const placeholder = await insertAccount(db, 'placeholder-notices', SSO_SECRET_KEY, {
      email: 'user_placeholdernotices0001@users.clerk.local',
    });
    for (const [account, subject] of [
      [overridden, 'sub-overridden-notices'],
      [placeholder, 'sub-placeholder-notices'],
    ] as const) {
      expect(await actOn(account, subject)).toContain(
        'Their address is not confirmed or gets no mail, so they were not emailed.',
      );
    }
    await pause(1_000);
    expect(
      catcher.messages.filter((m) => m.to.includes(overridden.email) || m.to.includes(placeholder.email)),
    ).toEqual([]);
  }, 30_000);

  it('discards a set-up not yet confirmed when no code is given, and turns two-step off only with one', async () => {
    const ned = await person('ned');
    await as(ned.session, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
    expect((await turnOff(ned.session, { totp: '123456', backup_code: 'AAAA' }).expect(400)).body.code).toBe(
      'reverify_one_method',
    );
    await turnOff(ned.session).expect(204);
    expect(await factorRows(ned.id)).toEqual({ totp: 0, codes: 0 });
    expect((await turnOff(ned.session).expect(409)).body.code).toBe('two_step_off');

    const { secret, session } = await enrol(ned.id, ned.session);
    expect((await turnOff(session).expect(400)).body.code).toBe('reverify_one_method');
    expect(await factorRows(ned.id)).toEqual({ totp: 1, codes: 10 });
    await turnOff(session, { totp: totpNow(secret) }).expect(204);
    expect(await factorRows(ned.id)).toEqual({ totp: 0, codes: 0 });
  });

  it('sweeps a set-up never confirmed within thirty minutes and refuses its code, keeping a fresh set-up and two-step turned on', async () => {
    const [old, fresh, on] = await Promise.all([person('old-set-up'), person('fresh-set-up'), person('on')]);
    const started = await as(old.session, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
    await as(fresh.session, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
    await enrol(on.id, on.session);
    await db.query(
      `UPDATE user_totp SET created_at = now() - interval '31 minutes' WHERE user_id = ANY($1::uuid[])`,
      [[old.id, on.id]],
    );
    expect((await confirm(old.session, totpNow(started.body.secret as string)).expect(409)).body.code).toBe(
      'two_step_off',
    );

    await sweepTwoStepSetUps(sqlOver(app.get(DataSource).manager));

    const { rows } = await db.query<{ user_id: string; confirmed: boolean }>(
      `SELECT user_id, confirmed_at IS NOT NULL AS confirmed FROM user_totp WHERE user_id = ANY($1::uuid[])`,
      [[old.id, fresh.id, on.id]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.user_id, r.confirmed]))).toEqual({
      [fresh.id]: false,
      [on.id]: true,
    });
  });

  it('starts a set-up again over one never confirmed, with a new secret and thirty minutes more, refusing the old secret’s code', async () => {
    const rex = await person('rex');
    const start = () => as(rex.session, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
    const first = (await start()).body.secret as string;
    await db.query(
      `UPDATE user_totp SET created_at = now() - interval '31 minutes', last_step = $2 WHERE user_id = $1`,
      [rex.id, stepNow() + 100],
    );
    const again = (await start()).body.secret as string;
    expect(again).not.toBe(first);

    expect((await confirm(rex.session, totpNow(first)).expect(400)).body.code).toBe('code_invalid');
    const confirmed = await confirm(rex.session, totpNow(again)).expect(200);
    expect(confirmed.body.backup_codes).toHaveLength(10);
    expect(await factorRows(rex.id)).toEqual({ totp: 1, codes: 10 });
  });

  it('sarati-reset-two-step turns two-step off by email or id, ends every session, clears the wrong-code count and emails the account, refusing an unknown or deleted one', async () => {
    const mail = mailEnv();
    const counted = async (userId: string): Promise<number> =>
      (
        await db.query(`SELECT 1 FROM sign_in_failures WHERE key_hash = $1`, [
          secondFactorKeyOf(SSO_SECRET_KEY, userId),
        ])
      ).rowCount ?? 0;

    const lee = await person('lee');
    const { secret } = await enrol(lee.id, lee.session);
    const step = stepOf(await login(lee));
    await secondFactor(step, { totp: wrongTotpNow(secret) }).expect(400);
    expect(await counted(lee.id)).toBe(1);

    const reset = await resetCli([` ${lee.email} `], mail);
    expect(reset.code).toBe(0);
    expect(reset.out).toContain(`Turned off two-step verification for ${lee.email}`);
    expect(reset.out).toContain('1 session(s) ended');
    expect(reset.out).toContain('They were emailed that it is off.');
    expect(await factorRows(lee.id)).toEqual({ totp: 0, codes: 0 });
    expect(await counted(lee.id)).toBe(0);
    expect((await me(lee.session).expect(401)).body.code).toBe('token_rejected');
    expect((await secondFactor(step, { totp: totpNow(secret) }).expect(400)).body.code).toBe(
      'second_factor_expired',
    );
    expect((await catcher.to(lee.email, OFF_SUBJECT)).text).toContain('Whoever runs this Sarati turned off');
    const { rows: events } = await db.query(
      `SELECT payload FROM domain_events WHERE subject_id = $1 AND type = 'user.two_step_disabled'`,
      [lee.id],
    );
    expect(events).toEqual([{ payload: { via: 'operator' } }]);
    expect(Object.keys((await login(lee).expect(200)).body)).toContain('token');

    expect(await resetCli([lee.id])).toEqual({
      code: 0,
      out: `Two-step verification is already off for ${lee.email}. Nothing changed.\n`,
    });
    const pat = await person('pat');
    await as(pat.session, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
    expect(await resetCli([pat.id])).toEqual({
      code: 0,
      out: `Two-step verification is already off for ${pat.email}. Nothing changed.\n`,
    });
    expect(await factorRows(pat.id)).toEqual({ totp: 1, codes: 0 });
    await me(pat.session).expect(200);
    const mo = await person('mo');
    await enrol(mo.id, mo.session);
    const unmailed = await resetCli([mo.id]);
    expect([unmailed.code, unmailed.out]).toEqual([
      0,
      expect.stringContaining('No email transport is configured'),
    ]);
    expect(await factorRows(mo.id)).toEqual({ totp: 0, codes: 0 });
    const nia = await person('nia');
    await enrol(nia.id, nia.session);
    const unsent = await resetCli([nia.id], { ...mail, SMTP_PORT: '22039' });
    expect([unsent.code, unsent.out]).toEqual([0, expect.stringContaining('They could not be emailed:')]);
    expect(await factorRows(nia.id)).toEqual({ totp: 0, codes: 0 });

    const unknown = await resetCli(['nobody-here@e2e.local']);
    expect([unknown.code, unknown.out]).toEqual([1, 'No account with the email nobody-here@e2e.local.\n']);
    const gone = await person('gone');
    await enrol(gone.id, gone.session);
    await db.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [gone.id]);
    expect(await resetCli([gone.id])).toEqual({ code: 1, out: 'This account has been deleted.\n' });
    expect(await factorRows(gone.id)).toEqual({ totp: 1, codes: 10 });
    expect((await resetCli([])).code).toBe(1);
  }, 60_000);

  describe('writers on one account take turns', () => {
    beforeAll(() => person('not-the-last-account'));

    const parkedHolding = () => probes.holdQuery(/FOR NO KEY UPDATE OF u/, 'after');

    it('confirms a set-up a turn-off with no code waits behind, which then finds two-step on and turns nothing off', async () => {
      const oz = await person('confirm-first');
      const started = await as(oz.session, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
      const parked = parkedHolding();
      try {
        const confirming = confirm(oz.session, totpNow(started.body.secret as string)).then((res) => res);
        await reached(parked.arrived, 'the confirm holding its account');
        const discarding = turnOff(oz.session).then((res) => res);
        await waiterAt([ADMISSION], [], discarding);
        parked.release();
        const confirmed = await confirming;
        expect([confirmed.status, (confirmed.body.backup_codes as string[]).length]).toEqual([200, 10]);
        expect(((await discarding).body as { code: string }).code).toBe('reverify_one_method');
      } finally {
        parked.restore();
      }
      expect(await factorRows(oz.id)).toEqual({ totp: 1, codes: 10 });
    });

    it('discards a set-up before a confirm waiting behind it, which then answers two-step off and shows no codes', async () => {
      const pia = await person('discard-first');
      const started = await as(pia.session, from(app).post('/api/account/two-step/totp'))
        .send({})
        .expect(200);
      const parked = parkedHolding();
      try {
        const discarding = turnOff(pia.session).then((res) => res);
        await reached(parked.arrived, 'the turn-off holding its account');
        const confirming = confirm(pia.session, totpNow(started.body.secret as string)).then((res) => res);
        await waiterAt([ADMISSION], [], confirming);
        parked.release();
        expect((await discarding).status).toBe(204);
        const refused = await confirming;
        expect([refused.status, refused.body.code, refused.body.backup_codes]).toEqual([
          409,
          'two_step_off',
          undefined,
        ]);
      } finally {
        parked.restore();
      }
      expect(await factorRows(pia.id)).toEqual({ totp: 0, codes: 0 });
    });

    it('refuses a confirm whose session another device signed out while it waited for its account, turning nothing on and signing no one else out', async () => {
      const sol = await person('confirm-signed-out');
      const other = await sessionFor(db, sol.id, SSO_SECRET_KEY);
      const started = await as(sol.session, from(app).post('/api/account/two-step/totp'))
        .send({})
        .expect(200);
      const parked = probes.holdQuery(/FOR NO KEY UPDATE OF u/, 'before');
      try {
        const confirming = confirm(sol.session, totpNow(started.body.secret as string)).then((res) => res);
        await reached(parked.arrived, 'the confirm reaching its account');
        await as(other, from(app).delete(`/api/account/sessions/${sidOf(sol.session)}`)).expect(204);
        parked.release();
        const refused = await confirming;
        expect([refused.status, refused.body.code, refused.body.backup_codes]).toEqual([
          401,
          'session_ended',
          undefined,
        ]);
      } finally {
        parked.restore();
      }
      const { rows } = await db.query(`SELECT confirmed_at FROM user_totp WHERE user_id = $1`, [sol.id]);
      expect(rows).toEqual([{ confirmed_at: null }]);
      expect(await factorRows(sol.id)).toEqual({ totp: 1, codes: 0 });
      await me(other).expect(200);
    });

    it('holds the session that confirms until two-step is on, so another device signing it out meanwhile waits, and is itself the one signed out', async () => {
      const ray = await person('confirm-holds-session');
      const other = await sessionFor(db, ray.id, SSO_SECRET_KEY);
      const started = await as(ray.session, from(app).post('/api/account/two-step/totp'))
        .send({})
        .expect(200);
      const parked = probes.holdQuery(KEPT_SESSION, 'after');
      try {
        const confirming = confirm(ray.session, totpNow(started.body.secret as string)).then((res) => res);
        await reached(parked.arrived, 'the confirm holding its session');
        const signingOut = as(other, from(app).delete(`/api/account/sessions/${sidOf(ray.session)}`)).then(
          (res) => res,
        );
        expect(await waiterAt([ENDING_ONE], [], signingOut)).not.toBeNull();
        parked.release();
        const confirmed = await confirming;
        expect([confirmed.status, (confirmed.body.backup_codes as string[]).length]).toEqual([200, 10]);
        const refused = await signingOut;
        expect([refused.status, refused.body.code]).toEqual([404, 'session_not_found']);
        await me(confirmed.body.token as string).expect(200);
      } finally {
        parked.restore();
      }
      expect(await factorRows(ray.id)).toEqual({ totp: 1, codes: 10 });
      await me(ray.session).expect(401);
      expect(await endedAs(other)).toBe('others_revoked');
    });

    it('signs out every other device only once a confirm holding the account is done, by when its own session has ended, so it ends none and the two never deadlock', async () => {
      const kim = await person('confirm-beside-sign-out-all');
      const other = await sessionFor(db, kim.id, SSO_SECRET_KEY);
      const third = await sessionFor(db, kim.id, SSO_SECRET_KEY);
      const started = await as(kim.session, from(app).post('/api/account/two-step/totp'))
        .send({})
        .expect(200);
      const before = await probes.deadlocks();
      const parked = probes.holdQuery(KEPT_SESSION, 'after');
      try {
        const confirming = confirm(kim.session, totpNow(started.body.secret as string)).then((res) => res);
        await reached(parked.arrived, 'the confirm holding its session');
        const signingOutAll = as(other, from(app).post('/api/account/sessions/revoke-others')).then(
          (res) => res,
        );
        expect(await waiterAt([SIGNING_OUT_OTHERS], [], signingOutAll)).not.toBeNull();
        parked.release();
        const confirmed = await confirming;
        expect(confirmed.status).toBe(200);
        const all = await signingOutAll;
        expect([all.status, all.body.code]).toEqual([401, 'session_ended']);
        await me(confirmed.body.token as string).expect(200);
      } finally {
        parked.restore();
      }
      expect(await probes.deadlocksSince(before)).toBe(0);
      expect(await factorRows(kim.id)).toEqual({ totp: 1, codes: 10 });
      expect(await Promise.all([other, third].map(endedAs))).toEqual(['others_revoked', 'others_revoked']);
    });

    it('refuses a password confirmation two-step turned on beneath once it was checked, stamping nothing', async () => {
      const tia = await person('reverify-under-enrol');
      const recent = await sessionFor(db, tia.id, SSO_SECRET_KEY, { verifiedAgoMs: 9 * 60_000 });
      await as(recent, from(app).post('/api/account/two-step/totp')).send({}).expect(200);
      const before = await verifiedAt(recent);
      const parked = probes.holdQuery(/UPDATE auth_sessions s\s+SET authenticated_at = now\(\)/, 'before');
      try {
        const reverifying = as(recent, from(app).post('/api/auth/session/reverify'))
          .send({ password: tia.password })
          .then((res) => res);
        await reached(parked.arrived, 'the confirmation stamping its session');
        // Turned on in the table alone: through its route the session would have a new id, and the stamp nothing to find.
        await db.query(`UPDATE user_totp SET confirmed_at = now() WHERE user_id = $1`, [tia.id]);
        parked.release();
        const refused = await reverifying;
        expect([refused.status, refused.body.code, refused.body.token]).toEqual([
          409,
          'reverify_with_second_factor',
          undefined,
        ]);
        expect(setCookieOf(refused)).toEqual([]);
      } finally {
        parked.restore();
      }
      expect(await verifiedAt(recent)).toBe(before);
    });

    it('refuses a confirm whose set-up the sweeper removed while it judged the code, keeping no backup codes', async () => {
      const uma = await person('swept-mid-confirm');
      const started = await as(uma.session, from(app).post('/api/account/two-step/totp'))
        .send({})
        .expect(200);
      const parked = probes.holdQuery(/created_at > now\(\) - make_interval/, 'after');
      try {
        const confirming = confirm(uma.session, totpNow(started.body.secret as string)).then((res) => res);
        await reached(parked.arrived, 'the confirm reading its set-up');
        await db.query(`UPDATE user_totp SET created_at = now() - interval '31 minutes' WHERE user_id = $1`, [
          uma.id,
        ]);
        await sweepTwoStepSetUps(sqlOverClient(db));
        parked.release();
        const refused = await confirming;
        expect([refused.status, refused.body.code, refused.body.backup_codes]).toEqual([
          409,
          'two_step_off',
          undefined,
        ]);
      } finally {
        parked.restore();
      }
      expect(await factorRows(uma.id)).toEqual({ totp: 0, codes: 0 });
    });

    it('ends a step a deletion mark reached its account before, opening no session', async () => {
      const vic = await person('step-after-mark');
      const { secret } = await enrol(vic.id, vic.session);
      const step = stepOf(await login(vic));
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        await marker.query('BEGIN');
        expect((await markDeletion(sqlOverClient(marker), vic.id, false)).blockers).toEqual([]);
        const stepping = secondFactor(step, { totp: totpNow(secret) }).then((res) => res);
        await waiterAt(
          ['%UPDATE auth_sessions s SET second_factor_attempts%', ...STEP_ACCOUNT],
          [],
          stepping,
        );
        await marker.query('COMMIT');
        const ended = await stepping;
        expect([ended.status, ended.body.code, ended.body.token]).toEqual([
          400,
          'second_factor_expired',
          undefined,
        ]);
      } finally {
        await marker.end();
      }
      expect((await db.query(`SELECT 1 FROM auth_sessions WHERE user_id = $1`, [vic.id])).rows).toEqual([]);
    });

    it('lets a step holding its account become a session before a deletion mark waiting on it, which then ends that session', async () => {
      const wes = await person('step-before-mark');
      const { secret } = await enrol(wes.id, wes.session);
      const step = stepOf(await login(wes));
      const before = await probes.deadlocks();
      const parked = probes.holdQuery(
        /^\s*SELECT u\.id FROM users u WHERE u\.id = \$1[\s\S]*FOR SHARE/,
        'after',
      );
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        const stepping = secondFactor(step, { totp: totpNow(secret) }).then((res) => res);
        await reached(parked.arrived, 'the step holding its account');
        await marker.query('BEGIN');
        const { pid } = (await marker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!;
        const mark = markDeletion(sqlOverClient(marker), wes.id, false);
        await backendWaiting(pid);
        parked.release();
        const granted = await stepping;
        expect(granted.status).toBe(200);
        expect((await mark).blockers).toEqual([]);
        await marker.query('COMMIT');
        expect((await me(granted.body.token as string).expect(401)).body.code).toBe('token_rejected');
      } finally {
        parked.restore();
        await marker.end();
      }
      expect(await probes.deadlocksSince(before)).toBe(0);
      expect(await factorRows(wes.id)).toEqual({ totp: 0, codes: 0 });
    });

    it('refuses a confirm a deletion mark reached the account before, leaving the tombstone no factor', async () => {
      const quin = await person('mark-first');
      const started = await as(quin.session, from(app).post('/api/account/two-step/totp'))
        .send({})
        .expect(200);
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        await marker.query('BEGIN');
        expect((await markDeletion(sqlOverClient(marker), quin.id, false)).blockers).toEqual([]);
        const confirming = confirm(quin.session, totpNow(started.body.secret as string)).then((res) => res);
        await waiterAt([ADMISSION], [], confirming);
        await marker.query('COMMIT');
        const refused = await confirming;
        expect([refused.status, refused.body.code]).toEqual([401, 'account_deleted']);
      } finally {
        await marker.end();
      }
      expect(await factorRows(quin.id)).toEqual({ totp: 0, codes: 0 });
    });

    it('lets a confirm holding the account finish before a deletion mark waiting on it, which then deletes its factors', async () => {
      const rae = await person('confirm-before-mark');
      const started = await as(rae.session, from(app).post('/api/account/two-step/totp'))
        .send({})
        .expect(200);
      const before = await probes.deadlocks();
      const parked = parkedHolding();
      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        const confirming = confirm(rae.session, totpNow(started.body.secret as string)).then((res) => res);
        await reached(parked.arrived, 'the confirm holding its account');
        await marker.query('BEGIN');
        const { pid } = (await marker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!;
        const mark = markDeletion(sqlOverClient(marker), rae.id, false);
        await backendWaiting(pid);
        parked.release();
        expect((await confirming).status).toBe(200);
        expect((await mark).blockers).toEqual([]);
        await marker.query('COMMIT');
      } finally {
        parked.restore();
        await marker.end();
      }
      expect(await probes.deadlocksSince(before)).toBe(0);
      expect(await factorRows(rae.id)).toEqual({ totp: 0, codes: 0 });
    });
  });

  describe('a single sign-on step that moves its account’s address, against a step or a confirmation that moves none', () => {
    const subject = 'sub-mover';
    let mover = '';
    let session = '';
    let secret = '';
    let moves = 0;

    beforeAll(async () => {
      idpPerson(subject, 'mover@e2e.local');
      const made = await oidcSessionOf(subject);
      mover = made.body.user.id as string;
      session = made.body.token as string;
      ({ secret, session } = await enrol(mover, session));
    });

    const addressOf = async (): Promise<string> =>
      (await db.query(`SELECT email FROM users WHERE id = $1`, [mover])).rows[0].email as string;

    /** A sign-on step at the account's own address, which moves nothing. */
    const stillStep = async (): Promise<(code: string) => Promise<request.Response>> => {
      idpPerson(subject, await addressOf());
      const token = stepOf(await oidcSignIn(subject));
      return (code) => secondFactor(token, { totp: code }).then((res) => res);
    };

    const reverify = (): Promise<(code: string) => Promise<request.Response>> =>
      Promise.resolve((code) =>
        as(session, from(app).post('/api/auth/session/reverify'))
          .send({ totp: code })
          .then((res) => res),
      );

    /** Parks the first of the two at the authenticator's row, then the other behind it, and lets both through. */
    const race = async (
      first: 'moving' | 'other',
      other: () => Promise<(code: string) => Promise<request.Response>>,
    ): Promise<void> => {
      await freshStep(mover);
      const spendOther = await other();
      moves += 1;
      const target = `mover.${moves}@e2e.local`;
      idpPerson(subject, target);
      const moving = stepOf(await oidcSignIn(subject));
      expect(
        (await db.query(`SELECT pending_address FROM auth_sessions WHERE id = $1`, [moving.split('.')[0]]))
          .rows,
      ).toEqual([{ pending_address: target }]);
      const before = await probes.deadlocks();
      const [earlier, later] = [totpAt(secret, stepNow()), totpAt(secret, stepNow() + 1)];
      const spendMoving = (code: string) => secondFactor(moving, { totp: code }).then((res) => res);
      const answers = await holding(
        { sql: 'SELECT 1 FROM user_totp WHERE user_id = $1 FOR UPDATE', params: [mover] },
        async () => {
          const [firstSpend, thenSpend] =
            first === 'moving' ? [spendMoving, spendOther] : [spendOther, spendMoving];
          const firstAnswer = firstSpend(earlier);
          const firstPid = await waiterAt([SPENDING_TOTP], [], firstAnswer);
          const thenAnswer = thenSpend(later);
          await waiterAt([SPENDING_TOTP, ...STEP_ACCOUNT], firstPid === null ? [] : [firstPid], thenAnswer);
          return first === 'moving' ? [firstAnswer, thenAnswer] : [thenAnswer, firstAnswer];
        },
      );
      const [moved, spent] = await Promise.all(answers);
      expect([moved!.status, moved!.body.code, spent!.status, spent!.body.code]).toEqual([
        200,
        undefined,
        200,
        undefined,
      ]);
      expect(moved!.body.user.email).toBe(target);
      expect(await addressOf()).toBe(target);
      expect(await probes.deadlocksSince(before)).toBe(0);
    };

    it('moves the address and passes a step that moves none, whichever reaches the authenticator first, with no deadlock', async () => {
      await race('moving', stillStep);
      await race('other', stillStep);
    }, 60_000);

    it('moves the address and confirms it is you by a code, whichever reaches the authenticator first, with no deadlock', async () => {
      await race('moving', reverify);
      await race('other', reverify);
    }, 60_000);
  });

  describe('on an instance that sends no mail', () => {
    let offline: INestApplication;
    let side: Client;
    const offlineProbes = lockProbes(
      () => offline,
      () => db,
    );

    beforeAll(async () => {
      offline = await bootSsoApp(databaseUrl, {
        LOCAL_AUTH_ENABLED: 'true',
        OIDC_ISSUER: idp.issuer,
        OIDC_CLIENT_ID: idp.clientId,
        OIDC_CLIENT_SECRET: idp.clientSecret,
      });
      side = new Client({ connectionString: databaseUrl });
      await side.connect();
    }, 60_000);

    afterAll(async () => {
      await side?.end();
      await offline?.close();
    });

    it('judges the invite a sign-in waiting for its second factor carries under the admission lock, so an account confirming the address while the code is checked leaves the accept refused', async () => {
      const owner = await person('vouched-step-owner');
      const vouched = await insertAccount(db, 'vouched-step', SSO_SECRET_KEY, { vouched: true });
      await connectSso(vouched, 'sub-vouched-step');
      const { secret } = await enrol(vouched.id, vouched.session);
      const org = await as(owner.session, from(app).post('/api/orgs'))
        .send({ name: 'Vouched team' })
        .expect(201);
      const invite = await as(owner.session, from(app).post(`/api/orgs/${org.body.id as string}/invites`))
        .send({ email: vouched.email })
        .expect(201);
      const step = stepOf(await oidcSignIn('sub-vouched-step', { invite_token: invite.body.token }, offline));

      await side.query('SELECT pg_advisory_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
      let promoting: Promise<request.Response> | undefined;
      try {
        const { rows: held } = await side.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const waited = offlineProbes.queuedBehind(
          /^SELECT pg_advisory_xact_lock\(\$1, 0\)$/,
          (params) => params[0] === ADMISSION_LOCK_SPACE,
          held[0]!.pid,
        );
        promoting = from(offline)
          .post('/api/auth/session/second-factor')
          .send({ second_factor_token: step, totp: totpNow(secret) })
          .then((res) => res);
        await waited;
        await insertAccount(side, 'vouched-step-prover', SSO_SECRET_KEY, { email: vouched.email });
      } finally {
        await side.query('SELECT pg_advisory_unlock($1, 0)', [ADMISSION_LOCK_SPACE]);
      }
      const refused = await promoting;
      expect([refused.status, refused.body.code]).toEqual([403, 'invite_needs_confirmed_email']);
      expect(
        (
          await db.query(
            `SELECT i.accepted_at, m.id AS member FROM org_invites i
               LEFT JOIN org_members m ON m.org_id = i.org_id AND m.user_id = $2
              WHERE i.token = $1`,
            [invite.body.token, vouched.id],
          )
        ).rows,
      ).toEqual([{ accepted_at: null, member: null }]);
    });
  });

  describe('with no FERNET_KEY, or another one', () => {
    let other: INestApplication;
    let savedKey: string | undefined;

    beforeAll(() => {
      savedKey = process.env.FERNET_KEY;
    });

    afterEach(async () => {
      await other?.close();
      process.env.FERNET_KEY = savedKey;
    });

    it('refuses to start without a key, and judges an authenticator it cannot read as unreadable while a backup code still passes', async () => {
      const jo = await person('jo');
      const { secret, backupCodes } = await enrol(jo.id, jo.session);
      const kim = await person('kim');

      delete process.env.FERNET_KEY;
      other = await bootSsoApp(databaseUrl, { LOCAL_AUTH_ENABLED: 'true' });
      const unavailable = await as(kim.session, from(other).post('/api/account/two-step/totp'))
        .send({})
        .expect(503);
      expect(unavailable.body.code).toBe('two_step_unavailable');
      expect((await db.query(`SELECT 1 FROM user_totp WHERE user_id = $1`, [kim.id])).rowCount).toBe(0);
      await other.close();

      process.env.FERNET_KEY = Buffer.from('another-e2e-only-fernet-key!!!!!').toString('base64url');
      other = await bootSsoApp(databaseUrl, { LOCAL_AUTH_ENABLED: 'true' });
      const step = stepOf(
        await from(other).post('/api/auth/local/login').send({ email: jo.email, password: jo.password }),
      );
      const unreadable = await from(other)
        .post('/api/auth/session/second-factor')
        .send({ second_factor_token: step, totp: totpNow(secret) })
        .expect(409);
      expect(unreadable.body.code).toBe('authenticator_unreadable');
      await from(other)
        .post('/api/auth/session/second-factor')
        .send({ second_factor_token: step, backup_code: backupCodes[0] })
        .expect(200);
    });
  });
});

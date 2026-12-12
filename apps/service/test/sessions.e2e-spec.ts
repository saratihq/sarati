import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { decodeJwt, SignJWT } from 'jose';
import { Client } from 'pg';
import type request from 'supertest';

import { AuthSweeper } from '../src/auth/sessions/auth-sweeper';
import { insertAccount, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { OidcBrowser } from './support/oidc-browser';
import { type RealIdp, startRealIdp } from './support/oidc-idp';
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
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SEVEN_DAYS_S = 7 * 24 * 60 * 60;
const SAME_SITE = { 'Sec-Fetch-Site': 'same-origin' };

/** One browser: its address, its user agent, and what it holds — an access token and the refresh cookie. */
interface Jar {
  address: string;
  agent: string;
  token: string;
  cookie: string;
}

function refreshCookieOf(res: request.Response): { value: string; attributes: string } | null {
  const raw = ([] as string[])
    .concat(res.headers['set-cookie'] ?? [])
    .find((c) => c.startsWith('sarati_refresh='));
  if (!raw) return null;
  const [pair, ...attributes] = raw.split('; ');
  return { value: pair!.slice('sarati_refresh='.length), attributes: attributes.join('; ') };
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Every sign-in is a session row its holder can see and end, refreshed by a rotating HttpOnly cookie (constitution row 30). */
describe('revocable sessions (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let idp: RealIdp;
  let databaseUrl: string;
  let restoreEnv: () => void;
  let agents = 0;

  const person = async (label: string): Promise<Account> => {
    const account = await insertAccount(db, label, SSO_SECRET_KEY);
    await db.query(`DELETE FROM auth_sessions WHERE user_id = $1`, [account.id]);
    return account;
  };

  const signIn = async (who: Account): Promise<Jar> => {
    agents += 1;
    const jar = { address: clientAddress(), agent: `e2e-browser/${agents} (Macintosh)` };
    const res = await from(app, jar.address)
      .post('/api/auth/local/login')
      .set('User-Agent', jar.agent)
      .send({ email: who.email, password: who.password })
      .expect(200);
    return { ...jar, token: res.body.token as string, cookie: refreshCookieOf(res)!.value };
  };

  const as = (jar: Jar, req: request.Test): request.Test =>
    req.set('Authorization', `Bearer ${jar.token}`).set('User-Agent', jar.agent);

  const refresh = (
    jar: Jar,
    cookie = jar.cookie,
    headers: Record<string, string> = SAME_SITE,
  ): request.Test =>
    from(app, jar.address)
      .post('/api/auth/session/refresh')
      .set('User-Agent', jar.agent)
      .set('Cookie', `other=1; sarati_refresh=${cookie}`)
      .set(headers);

  const me = (jar: Jar): request.Test => as(jar, from(app, jar.address).get('/api/auth/me'));

  const sessionIdOf = (jar: Jar): string => decodeJwt(jar.token).sid as string;

  const ageSession = (jar: Jar, minutes: number): Promise<unknown> =>
    db.query(`UPDATE auth_sessions SET authenticated_at = now() - make_interval(mins => $2) WHERE id = $1`, [
      sessionIdOf(jar),
      minutes,
    ]);

  const reverify = (jar: Jar, password: string): request.Test =>
    as(jar, from(app, jar.address).post('/api/auth/session/reverify')).send({ password });

  const runCli = (script: string, args: string[], input = ''): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', `src/scripts/${script}`, ...args],
        { cwd: THIS_SERVICE, env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl } },
        (error, stdout, stderr) =>
          resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
      );
      child.stdin?.end(input);
    });

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    idp = await startRealIdp({
      redirectUri: REDIRECT_URI,
      accounts: {
        'sub-sso': { email: 'sso.person@example.com', email_verified: true, name: 'Sso Person' },
        'sub-other': { email: 'other.person@example.com', email_verified: true, name: 'Other Person' },
      },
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
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await idp?.stop();
    restoreEnv();
  });

  it('a sign-in opens a session row and sets its refresh cookie, HttpOnly, SameSite=Strict and only for the session path, never in the body', async () => {
    const ada = await person('ada');
    const address = clientAddress();
    const res = await from(app, address)
      .post('/api/auth/local/login')
      .set('User-Agent', 'e2e-first/1.0')
      .send({ email: ada.email, password: ada.password })
      .expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.body).sort()).toEqual(['expires_at', 'session_expires_at', 'token', 'user']);
    const cookie = refreshCookieOf(res)!;
    expect(cookie.attributes).toMatch(
      /^Path=\/api\/auth\/session; Max-Age=(604799|604800); HttpOnly; SameSite=Strict$/,
    );
    expect(JSON.stringify(res.body)).not.toContain(cookie.value.split('.')[1]!);
    const claims = decodeJwt(res.body.token as string);
    expect(claims).toMatchObject({
      iss: 'orchestr:local',
      sub: ada.id,
      method: 'password',
      sid: expect.any(String),
    });
    expect(claims.exp! - Math.floor(Date.now() / 1000)).toBeGreaterThan(9 * 60);
    expect(claims.exp! - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(10 * 60);
    expect(
      new Date(res.body.session_expires_at as string).getTime() / 1000 - Date.now() / 1000,
    ).toBeGreaterThan(SEVEN_DAYS_S - 60);

    const [sessionId, secret] = cookie.value.split('.');
    expect(sessionId).toBe(claims.sid);
    const { rows } = await db.query(
      `SELECT user_id, method, idp, refresh_hash, user_agent, host(ip) AS ip, revoked_at FROM auth_sessions WHERE id = $1`,
      [sessionId],
    );
    expect(rows).toEqual([
      {
        user_id: ada.id,
        method: 'password',
        idp: null,
        refresh_hash: sha256(secret!),
        user_agent: 'e2e-first/1.0',
        ip: address,
        revoked_at: null,
      },
    ]);
  });

  it('refresh rotates the secret every time; the one just rotated away still gets a token for 30 s without a new cookie, and any other reuse ends the session', async () => {
    const jar = await signIn(await person('rotate'));
    const first = await refresh(jar).expect(200);
    const rotated = refreshCookieOf(first)!.value;
    expect(rotated).not.toBe(jar.cookie);
    expect(rotated.split('.')[0]).toBe(sessionIdOf(jar));
    expect(Object.keys(first.body).sort()).toEqual(['expires_at', 'session_expires_at', 'token']);
    await me({ ...jar, token: first.body.token as string }).expect(200);

    const raced = await refresh(jar).expect(200);
    expect(refreshCookieOf(raced)).toBeNull();
    await me({ ...jar, token: raced.body.token as string }).expect(200);

    await db.query(`UPDATE auth_sessions SET rotated_at = now() - interval '31 seconds' WHERE id = $1`, [
      sessionIdOf(jar),
    ]);
    const reused = await refresh(jar).expect(401);
    expect(reused.body.code).toBe('session_ended');
    expect(refreshCookieOf(reused)).toEqual({
      value: '',
      attributes: 'Path=/api/auth/session; Max-Age=0; HttpOnly; SameSite=Strict',
    });
    const { rows } = await db.query(`SELECT revoked_reason FROM auth_sessions WHERE id = $1`, [
      sessionIdOf(jar),
    ]);
    expect(rows).toEqual([{ revoked_reason: 'refresh_reuse' }]);
    expect((await refresh(jar, rotated).expect(401)).body.code).toBe('session_ended');
    expect((await me({ ...jar, token: first.body.token as string }).expect(401)).body.code).toBe(
      'token_rejected',
    );
  });

  it('refresh answers only a request the browser says is from this site, and clears a cookie that names no live session', async () => {
    const jar = await signIn(await person('origin'));
    const foreign: Array<Record<string, string>> = [
      {},
      { Origin: 'https://evil.example' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ];
    for (const headers of foreign) {
      expect((await refresh(jar, jar.cookie, headers).expect(403)).body.code).toBe('origin_refused');
    }
    const fromClient = await refresh(jar, jar.cookie, { Origin: 'http://localhost:3100' }).expect(200);
    const current = refreshCookieOf(fromClient)!.value;

    const [id] = current.split('.');
    for (const cookie of ['', 'not-a-cookie', `${id}.short`, `${crypto.randomUUID()}.${'A'.repeat(43)}`]) {
      const res = await refresh(jar, cookie).expect(401);
      expect(res.body.code).toBe('session_ended');
      expect(refreshCookieOf(res)?.attributes).toContain('Max-Age=0');
    }
    await db.query(`UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    expect((await refresh(jar, current).expect(401)).body.code).toBe('session_ended');
  });

  it('signing out ends this session at once: its access token and its refresh cookie, and not another browser', async () => {
    const bo = await person('bo');
    const laptop = await signIn(bo);
    const phone = await signIn(bo);
    const out = await as(laptop, from(app, laptop.address).post('/api/auth/session/sign-out')).expect(204);
    expect(refreshCookieOf(out)?.attributes).toContain('Max-Age=0');

    expect((await me(laptop).expect(401)).body.code).toBe('token_rejected');
    expect((await refresh(laptop).expect(401)).body.code).toBe('session_ended');
    await me(phone).expect(200);
    await refresh(phone).expect(200);
    const { rows } = await db.query(`SELECT revoked_reason FROM auth_sessions WHERE id = $1`, [
      sessionIdOf(laptop),
    ]);
    expect(rows).toEqual([{ revoked_reason: 'signed_out' }]);
  });

  it('the device list shows each live session and marks this one; ending another confirms it is you in place, ending your own does not', async () => {
    const cy = await person('cy');
    const laptop = await signIn(cy);
    const phone = await signIn(cy);
    const list = await as(laptop, from(app, laptop.address).get('/api/account/sessions')).expect(200);
    expect(list.body).toEqual([
      expect.objectContaining({
        id: sessionIdOf(phone),
        current: false,
        method: 'password',
        idp: null,
        user_agent: phone.agent,
        ip: phone.address,
      }),
      expect.objectContaining({
        id: sessionIdOf(laptop),
        current: true,
        user_agent: laptop.agent,
        ip: laptop.address,
      }),
    ]);
    expect(JSON.stringify(list.body)).not.toMatch(/refresh_hash|authenticated_at/);

    await ageSession(laptop, 11);
    const refused = await as(
      laptop,
      from(app, laptop.address).delete(`/api/account/sessions/${sessionIdOf(phone)}`),
    ).expect(403);
    expect(refused.body.code).toBe('reauth_required');
    expect((await reverify(laptop, `${cy.password}-wrong`).expect(401)).body.code).toBe(
      'invalid_credentials',
    );

    const confirmed = await reverify(laptop, cy.password).expect(200);
    expect(refreshCookieOf(confirmed)!.value).not.toBe(laptop.cookie);
    const fresh: Jar = { ...laptop, token: confirmed.body.token as string };
    expect(decodeJwt(fresh.token).sid).toBe(sessionIdOf(laptop));
    expect((await refresh(laptop).expect(200)).headers['set-cookie']).toBeUndefined();

    await as(fresh, from(app, fresh.address).delete(`/api/account/sessions/${sessionIdOf(phone)}`)).expect(
      204,
    );
    expect((await me(phone).expect(401)).body.code).toBe('token_rejected');
    expect((await refresh(phone).expect(401)).body.code).toBe('session_ended');
    expect(
      (
        await as(
          fresh,
          from(app, fresh.address).delete(`/api/account/sessions/${sessionIdOf(phone)}`),
        ).expect(404)
      ).body.code,
    ).toBe('session_not_found');
    expect(
      (await as(fresh, from(app, fresh.address).delete('/api/account/sessions/not-an-id')).expect(404)).body
        .code,
    ).toBe('session_not_found');

    const other = await signIn(await person('stranger'));
    await as(fresh, from(app, fresh.address).delete(`/api/account/sessions/${sessionIdOf(other)}`)).expect(
      404,
    );
    await me(other).expect(200);

    const tablet = await signIn(cy);
    await ageSession(tablet, 30);
    await as(tablet, from(app, tablet.address).delete(`/api/account/sessions/${sessionIdOf(tablet)}`)).expect(
      204,
    );
    await me(tablet).expect(401);
    const { rows } = await db.query(
      `SELECT revoked_reason FROM auth_sessions WHERE id = ANY($1::uuid[]) ORDER BY created_at`,
      [[sessionIdOf(phone), sessionIdOf(tablet)]],
    );
    expect(rows).toEqual([{ revoked_reason: 'revoked' }, { revoked_reason: 'revoked' }]);
  });

  it('signing out of every other device ends each but this one, once you have confirmed it is you', async () => {
    const di = await person('di');
    const [here, two, three] = [await signIn(di), await signIn(di), await signIn(di)];
    await ageSession(here, 11);
    const path = '/api/account/sessions/revoke-others';
    expect((await as(here, from(app, here.address).post(path)).expect(403)).body.code).toBe(
      'reauth_required',
    );
    const fresh = { ...here, token: (await reverify(here, di.password).expect(200)).body.token as string };
    expect((await as(fresh, from(app, fresh.address).post(path)).expect(200)).body).toEqual({ revoked: 2 });
    for (const gone of [two, three]) {
      await me(gone).expect(401);
      await refresh(gone).expect(401);
    }
    await me(fresh).expect(200);
    expect(
      (await as(fresh, from(app, fresh.address).get('/api/account/sessions')).expect(200)).body.map(
        (s: { id: string }) => s.id,
      ),
    ).toEqual([sessionIdOf(here)]);
  });

  it('an API key never lists, ends, confirms or signs out a session, and minting one confirms it is you', async () => {
    const ed = await person('ed');
    const key = await insertApiKey(db, ed.id, ed.personalOrg);
    const withKey = (req: request.Test): request.Test => req.set('Authorization', `Bearer ${key}`);
    await withKey(from(app).get('/api/account/sessions')).expect(403);
    await withKey(from(app).post('/api/account/sessions/revoke-others')).expect(403);
    await withKey(from(app).post('/api/auth/session/reverify')).send({ password: ed.password }).expect(403);
    await withKey(from(app).post('/api/auth/session/sign-out')).expect(403);
    await withKey(from(app).post('/api/auth/oidc/reverify/start'))
      .send({ binding_hash: newBinding().bindingHash })
      .expect(403);

    const jar = await signIn(ed);
    await ageSession(jar, 11);
    const create = (holder: Jar): request.Test =>
      as(holder, from(app, holder.address).post('/api/api-keys')).send({
        name: 'ci',
        scopes: ['workflow:read'],
      });
    expect((await create(jar).expect(403)).body.code).toBe('reauth_required');
    const fresh = { ...jar, token: (await reverify(jar, ed.password).expect(200)).body.token as string };
    expect((await create(fresh).expect(201)).body.key).toMatch(/^ork_/);
  });

  describe('confirming it is you through single sign-on', () => {
    const signInSso = async (login: string, browser = new OidcBrowser()): Promise<Jar> => {
      const address = clientAddress();
      const { binding, bindingHash } = newBinding();
      const started = await from(app, address)
        .post('/api/auth/oidc/start')
        .send({ binding_hash: bindingHash })
        .expect(200);
      const callback = await browser.authorize(started.body.authorize_url as string, REDIRECT_URI, login);
      const res = await from(app, address)
        .post('/api/auth/oidc/complete')
        .send({ code: callback.code, state: callback.state, binding, iss: callback.iss })
        .expect(200);
      return {
        address,
        agent: 'e2e-sso',
        token: res.body.token as string,
        cookie: refreshCookieOf(res)!.value,
      };
    };

    const startReverify = async (jar: Jar) => {
      const { binding, bindingHash } = newBinding();
      const res = await as(jar, from(app, jar.address).post('/api/auth/oidc/reverify/start'))
        .send({ binding_hash: bindingHash })
        .expect(200);
      return { binding, state: res.body.state as string, url: res.body.authorize_url as string };
    };

    const completeReverify = async (jar: Jar, flow: { binding: string; url: string }, login: string) => {
      const callback = await new OidcBrowser().authorize(flow.url, REDIRECT_URI, login);
      return as(jar, from(app, jar.address).post('/api/auth/oidc/reverify/complete')).send({
        code: callback.code,
        state: callback.state,
        binding: flow.binding,
        iss: callback.iss,
      });
    };

    it('asks the provider to sign the person in again, binds the flow to the session that started it, and stamps that session', async () => {
      const laptop = await signInSso('sub-sso');
      const phone = await signInSso('sub-sso');
      expect(decodeJwt(laptop.token)).toMatchObject({ method: 'oidc', idp: idp.issuer });
      await ageSession(laptop, 11);
      expect(
        (await as(laptop, from(app, laptop.address).get('/api/account/deletion')).expect(200)).body
          .reauth_required,
      ).toBe(true);
      expect((await reverify(laptop, 'anything at all').expect(409)).body.code).toBe('password_unavailable');

      const elsewhere = await startReverify(laptop);
      expect(new URL(elsewhere.url).searchParams.get('max_age')).toBe('0');
      expect((await completeReverify(phone, elsewhere, 'sub-sso')).status).toBe(400);

      const flow = await startReverify(laptop);
      const confirmed = await completeReverify(laptop, flow, 'sub-sso');
      expect(confirmed.status).toBe(200);
      expect(refreshCookieOf(confirmed)!.value.split('.')[0]).toBe(sessionIdOf(laptop));
      const fresh = { ...laptop, token: confirmed.body.token as string };
      expect(
        (await as(fresh, from(app, fresh.address).get('/api/account/deletion')).expect(200)).body
          .reauth_required,
      ).toBe(false);
    }, 60_000);

    it('refuses an answer for an identity that is not the one connected to this account, and an account with none', async () => {
      const jar = await signInSso('sub-sso');
      const mismatch = await completeReverify(jar, await startReverify(jar), 'sub-other');
      expect({ status: mismatch.status, code: mismatch.body.code }).toEqual({
        status: 403,
        code: 'oidc_identity_mismatch',
      });

      const passwordOnly = await signIn(await person('no-sso'));
      const refused = await as(
        passwordOnly,
        from(app, passwordOnly.address).post('/api/auth/oidc/reverify/start'),
      )
        .send({ binding_hash: newBinding().bindingHash })
        .expect(404);
      expect(refused.body.code).toBe('oidc_not_linked');
    }, 60_000);
  });

  it('sarati-set-password ends every session of the account and says so; sarati-sign-out ends them all from the shell', async () => {
    const fay = await person('fay');
    const [one, two] = [await signIn(fay), await signIn(fay)];
    const newPassword = 'a-brand-new-password-long-enough';
    const set = await runCli('set-password.cli.ts', [fay.email], `${newPassword}\n${newPassword}\n`);
    expect(set).toEqual({ code: 0, out: expect.stringContaining('Every session was signed out.') });
    for (const jar of [one, two]) {
      expect((await me(jar).expect(401)).body.code).toBe('token_rejected');
      await refresh(jar).expect(401);
    }
    const { rows: events } = await db.query(
      `SELECT payload FROM domain_events WHERE type = 'user.password_changed' AND actor_user_id = $1`,
      [fay.id],
    );
    expect(events).toEqual([{ payload: { via: 'operator' } }]);

    const again = [
      await signIn({ ...fay, password: newPassword }),
      await signIn({ ...fay, password: newPassword }),
    ];
    const out = await runCli('sign-out.cli.ts', [fay.id]);
    expect(out).toEqual({ code: 0, out: expect.stringContaining('2 session(s) ended') });
    for (const jar of again) await me(jar).expect(401);
    const { rows } = await db.query(
      `SELECT DISTINCT revoked_reason FROM auth_sessions WHERE user_id = $1 ORDER BY 1`,
      [fay.id],
    );
    expect(rows).toEqual([{ revoked_reason: 'operator' }, { revoked_reason: 'password_changed' }]);
    expect((await runCli('sign-out.cli.ts', [])).code).not.toBe(0);
  }, 60_000);

  it('deleting the account ends every one of its sessions with the mark', async () => {
    const gil = await person('gil');
    const [here, there] = [await signIn(gil), await signIn(gil)];
    await as(here, from(app, here.address).post('/api/account/deletion'))
      .send({ confirm_email: gil.email })
      .expect(202);
    expect((await db.query(`SELECT 1 FROM auth_sessions WHERE user_id = $1`, [gil.id])).rows).toEqual([]);
    for (const jar of [here, there]) {
      await me(jar).expect(401);
      await refresh(jar).expect(401);
    }
  });

  it('the sweep deletes a session row a day after it ended or expired, and keeps every other', async () => {
    const hal = await person('hal');
    const insert = (ended: string | null, expires: string) =>
      db.query(
        `INSERT INTO auth_sessions (id, user_id, method, refresh_hash, authenticated_at, expires_at, revoked_at, revoked_reason)
         VALUES (gen_random_uuid(), $1, 'password', repeat('0', 64), now() - interval '8 days', now() + $3::interval,
                 now() - $2::interval, CASE WHEN $2::interval IS NULL THEN NULL ELSE 'revoked' END)
         RETURNING id`,
        [hal.id, ended, expires],
      );
    const kept = [
      await insert(null, '7 days'),
      await insert('23 hours', '7 days'),
      await insert(null, '-23 hours'),
    ].map((r) => r.rows[0].id as string);
    await insert('25 hours', '7 days');
    await insert(null, '-25 hours');

    expect(await app.get(AuthSweeper).sweep()).toBe(2);
    const { rows } = await db.query(`SELECT id FROM auth_sessions WHERE user_id = $1 ORDER BY id`, [hal.id]);
    expect(rows.map((r) => r.id as string)).toEqual([...kept].sort());
  });

  it('a token from before the upgrade names no session, so its holder signs in again once', async () => {
    const ivy = await person('ivy');
    const legacy = await new SignJWT({ method: 'password' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('orchestr:local')
      .setSubject(ivy.id)
      .setIssuedAt()
      .setExpirationTime('12h')
      .sign(new TextEncoder().encode(SSO_SECRET_KEY));
    const res = await from(app).get('/api/auth/me').set('Authorization', `Bearer ${legacy}`).expect(401);
    expect(res.body.code).toBe('token_rejected');
    await me(await signIn(ivy)).expect(200);
  });
});

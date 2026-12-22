import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { decodeJwt, SignJWT } from 'jose';
import { Client } from 'pg';
import type request from 'supertest';

import { writePassword } from '../src/auth/credentials';
import { hashPassword } from '../src/auth/local/password';
import { AuthSweeper } from '../src/auth/sessions/auth-sweeper';
import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { markDeletion } from '../src/accounts/account-deletion.sql';
import { sqlOverClient } from '../src/database/sql-port';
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

  // The token a refresh mints once the holder last proved who they are `minutes` ago.
  const aged = async (jar: Jar, minutes: number): Promise<Jar> => {
    await db.query(
      `UPDATE auth_sessions SET authenticated_at = now() - make_interval(mins => $2) WHERE id = $1`,
      [sessionIdOf(jar), minutes],
    );
    const res = await refresh(jar).expect(200);
    return { ...jar, token: res.body.token as string, cookie: refreshCookieOf(res)!.value };
  };

  /** Lets `seconds` more go by since the session's last rotation. */
  const sinceRotation = (jar: Jar, seconds: number): Promise<unknown> =>
    db.query(`UPDATE auth_sessions SET rotated_at = rotated_at - make_interval(secs => $2) WHERE id = $1`, [
      sessionIdOf(jar),
      seconds,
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

  const parkedOrSettled = async (pending: Promise<unknown>): Promise<void> => {
    let settled = false;
    void pending.finally(() => {
      settled = true;
    });
    while (!settled) {
      const { rows } = await db.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if ((rows[0] as { n: number }).n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const waitingOnLocks = async (count: number): Promise<void> => {
    for (;;) {
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows[0]!.n >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    idp = await startRealIdp({
      redirectUri: REDIRECT_URI,
      accounts: {
        'sub-sso': { email: 'sso.person@example.com', email_verified: true, name: 'Sso Person' },
        'sub-other': { email: 'other.person@example.com', email_verified: true, name: 'Other Person' },
        'sub-leaving': { email: 'leaving.person@example.com', email_verified: false, name: 'Leaving Person' },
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
    jest.spyOn(app.get(AccountDeletionService), 'sweep').mockResolvedValue();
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

  it('refresh rotates the secret every time; a retry of the one just rotated away is sent the same new cookie for 30 s, and a secret this session issued, used again later, ends it', async () => {
    const jar = await signIn(await person('rotate'));
    const first = await refresh(jar).expect(200);
    const rotated = refreshCookieOf(first)!.value;
    expect(rotated).not.toBe(jar.cookie);
    expect(rotated.split('.')[0]).toBe(sessionIdOf(jar));
    expect(Object.keys(first.body).sort()).toEqual(['expires_at', 'session_expires_at', 'token']);
    await me({ ...jar, token: first.body.token as string }).expect(200);

    const raced = await refresh(jar).expect(200);
    expect(refreshCookieOf(raced)?.value).toBe(rotated);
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

  it('a browser whose answers keep getting lost is sent the same new cookie for as long as it asks again within 30 s, and one a re-verification rotated away is not', async () => {
    const holder = await person('keeps-asking');
    const jar = await signIn(holder);
    const rotated = refreshCookieOf(await refresh(jar).expect(200))!.value;
    for (let asked = 0; asked < 4; asked += 1) {
      await sinceRotation(jar, 20);
      expect(refreshCookieOf(await refresh(jar).expect(200))?.value).toBe(rotated);
    }
    const carriedOn = await refresh(jar, rotated).expect(200);
    await sinceRotation(jar, 31);
    await refresh(jar).expect(401);
    await me({ ...jar, token: carriedOn.body.token as string }).expect(401);

    const confirming = await signIn(holder);
    await reverify(confirming, holder.password).expect(200);
    const since = async (): Promise<Date> =>
      (await db.query(`SELECT rotated_at FROM auth_sessions WHERE id = $1`, [sessionIdOf(confirming)]))
        .rows[0].rotated_at as Date;
    const at = await since();
    expect(refreshCookieOf(await refresh(confirming).expect(200))).toBeNull();
    expect(await since()).toEqual(at);
  });

  it('a replaced cookie sent every 29 s ends the session once ten minutes have gone by since the renewal, however lately it was sent; a browser back after hours that renews and then loses its answers has those ten minutes too', async () => {
    const goesBy = (jar: Jar, seconds: number): Promise<unknown> =>
      db.query(
        `UPDATE auth_sessions SET rotated_at = rotated_at - make_interval(secs => $2),
                last_seen_at = last_seen_at - make_interval(secs => $2) WHERE id = $1`,
        [sessionIdOf(jar), seconds],
      );
    const asksUntilRefused = async (jar: Jar, current: string): Promise<number> => {
      for (let asked = 0; asked < 40; asked += 1) {
        await goesBy(jar, 29);
        const res = await refresh(jar);
        if (res.status === 401) return asked;
        expect(refreshCookieOf(res)?.value).toBe(current);
      }
      return Infinity;
    };
    const jar = await signIn(await person('ten-minutes'));
    const current = refreshCookieOf(await refresh(jar).expect(200))!.value;
    await goesBy(jar, 8 * 3600);
    const next = refreshCookieOf(await refresh(jar, current).expect(200))!.value;

    // The twentieth, 580 s on, starts the 30 s for the last time.
    expect(await asksUntilRefused({ ...jar, cookie: current }, next)).toBe(21);
    const { rows } = await db.query(`SELECT revoked_reason FROM auth_sessions WHERE id = $1`, [
      sessionIdOf(jar),
    ]);
    expect(rows).toEqual([{ revoked_reason: 'refresh_reuse' }]);
    await refresh(jar, next).expect(401);
  });

  describe.each<[string, (jar: Jar, who: Account) => request.Test]>([
    [
      'signs out of every other device',
      (jar) => as(jar, from(app, jar.address).post('/api/account/sessions/revoke-others')).expect(200),
    ],
    [
      'changes the password',
      (jar, who) =>
        as(jar, from(app, jar.address).post('/api/account/password'))
          .send({ current_password: who.password, new_password: 'a-new-password-for-this-account' })
          .expect(204),
    ],
  ])('a replaced cookie somebody keeps sending every 29 s, once its owner %s', (_act, act) => {
    const keptAlive = async (who: Account): Promise<{ laptop: Jar; current: string; stolen: Jar }> => {
      const laptop = await signIn(who);
      const current = refreshCookieOf(await refresh(laptop).expect(200))!.value;
      let token = laptop.token;
      for (let asked = 0; asked < 3; asked += 1) {
        await sinceRotation(laptop, 29);
        const answer = await refresh(laptop).expect(200);
        expect(refreshCookieOf(answer)?.value).toBe(current);
        token = answer.body.token as string;
      }
      return { laptop, current, stolen: { ...laptop, token } };
    };

    it('from another device, gets nothing: not the replaced cookie, not the current one it was sent, not the access token, nor an ask already waiting', async () => {
      const owner = await person('kept-alive');
      const { current, stolen } = await keptAlive(owner);
      await me(stolen).expect(200);
      const phone = await signIn(owner);

      const holder = new Client({ connectionString: databaseUrl });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM auth_sessions WHERE id = $1 FOR UPDATE`, [sessionIdOf(stolen)]);
        const acted = act(phone, owner).then((res) => res);
        await parkedOrSettled(acted);
        const waiting = refresh(stolen).then((res) => res.status);
        await waitingOnLocks(2);
        await holder.query('COMMIT');
        await acted;
        expect(await waiting).toBe(401);
      } finally {
        await holder.end();
      }

      for (const cookie of [stolen.cookie, current]) {
        const refused = await refresh(stolen, cookie).expect(401);
        expect(refused.body).not.toHaveProperty('token');
      }
      await me(stolen).expect(401);
      await me(phone).expect(200);
      await refresh(phone).expect(200);
    });

    it("from the session it belongs to, which is kept, works only until that browser's next renewal and then ends the session", async () => {
      const owner = await person('kept-session');
      const { laptop, current, stolen } = await keptAlive(owner);
      await act(laptop, owner);
      expect(refreshCookieOf(await refresh(stolen).expect(200))?.value).toBe(current);
      const next = refreshCookieOf(await refresh(laptop, current).expect(200))!.value;
      await refresh(stolen).expect(401);
      await refresh(laptop, next).expect(401);
      await me(stolen).expect(401);
    });
  });

  it('a browser that never got a rotation recovers by sending its refresh again, and tabs that race one end holding the same cookie', async () => {
    const jar = await signIn(await person('lost'));
    const lost = refreshCookieOf(await refresh(jar).expect(200))!.value;
    const retried = await refresh(jar).expect(200);
    const recovered = refreshCookieOf(retried)!.value;
    expect(recovered).toBe(lost);
    await me({ ...jar, token: retried.body.token as string }).expect(200);

    await db.query(`UPDATE auth_sessions SET rotated_at = now() - interval '8 minutes' WHERE id = $1`, [
      sessionIdOf(jar),
    ]);
    const later = await refresh(jar, recovered).expect(200);
    const [tab, otherTab] = await Promise.all([
      refresh(jar, refreshCookieOf(later)!.value),
      refresh(jar, refreshCookieOf(later)!.value),
    ]);
    expect([tab.status, otherTab.status]).toEqual([200, 200]);
    expect(refreshCookieOf(tab)?.value).toBe(refreshCookieOf(otherTab)?.value);
    await db.query(`UPDATE auth_sessions SET rotated_at = now() - interval '8 minutes' WHERE id = $1`, [
      sessionIdOf(jar),
    ]);
    await refresh(jar, refreshCookieOf(tab)!.value).expect(200);
    const { rows } = await db.query(`SELECT revoked_at FROM auth_sessions WHERE id = $1`, [sessionIdOf(jar)]);
    expect(rows).toEqual([{ revoked_at: null }]);
  });

  it('a secret this session never issued is refused without ending it, however well it is shaped and whatever session it names', async () => {
    const jar = await signIn(await person('forged'));
    const victim = sessionIdOf(jar);
    const secret = jar.cookie.split('.')[1]!;
    const forged = [
      `${victim}.${'A'.repeat(64)}`,
      `${victim}.${secret.slice(0, -1)}${secret.endsWith('B') ? 'C' : 'B'}`,
      `${victim}.${refreshCookieOf(await refresh(await signIn(await person('other'))).expect(200))!.value.split('.')[1]}`,
    ];
    for (const cookie of forged) {
      const res = await refresh(jar, cookie).expect(401);
      expect(res.body.code).toBe('session_ended');
      expect(refreshCookieOf(res)?.attributes).toContain('Max-Age=0');
    }
    await me(jar).expect(200);
    await refresh(jar).expect(200);
    const { rows } = await db.query(`SELECT revoked_at FROM auth_sessions WHERE id = $1`, [victim]);
    expect(rows).toEqual([{ revoked_at: null }]);
  });

  it('a client address an inet column cannot hold never fails a sign-in or a refresh: a zone is dropped, a mapped IPv4 unwrapped, and anything else not kept', async () => {
    const kim = await person('kim');
    const res = await from(app, 'fe80::1%lo0')
      .post('/api/auth/local/login')
      .send({ email: kim.email, password: kim.password })
      .expect(200);
    const jar: Jar = {
      address: 'fe80::1%lo0',
      agent: 'e2e-zone',
      token: res.body.token as string,
      cookie: refreshCookieOf(res)!.value,
    };
    const addressNow = async (): Promise<unknown> =>
      (await db.query(`SELECT host(ip) AS ip FROM auth_sessions WHERE id = $1`, [sessionIdOf(jar)])).rows[0];
    expect(await addressNow()).toEqual({ ip: 'fe80::1' });
    for (const [address, kept] of [
      ['::ffff:198.18.9.9', '198.18.9.9'],
      ['unknown', null],
      ['fe80::2%25en0', 'fe80::2'],
    ] as const) {
      const rotated = await refresh({ ...jar, address }).expect(200);
      jar.cookie = refreshCookieOf(rotated)!.value;
      expect(await addressNow()).toEqual({ ip: kept });
    }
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
    for (const cookie of [
      '',
      'not-a-cookie',
      `${id}.short`,
      `${crypto.randomUUID()}.${'A'.repeat(43)}`,
      `${crypto.randomUUID()}.${'A'.repeat(64)}`,
    ]) {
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

  it('signing out ends the session its refresh cookie names when the access token has lapsed, but not from another site, and never by a secret this session did not issue', async () => {
    const flo = await person('flo');
    const jar = await signIn(flo);
    const lapsed = await new SignJWT({ method: 'password', sid: sessionIdOf(jar) })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('orchestr:local')
      .setSubject(flo.id)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 15 * 60)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(SSO_SECRET_KEY));
    const signOut = (cookie: string, headers: Record<string, string> = SAME_SITE): request.Test =>
      from(app, jar.address)
        .post('/api/auth/session/sign-out')
        .set('Authorization', `Bearer ${lapsed}`)
        .set('Cookie', `sarati_refresh=${cookie}`)
        .set(headers);

    const crossSite = await signOut(jar.cookie, { 'Sec-Fetch-Site': 'cross-site' }).expect(401);
    expect([crossSite.body.code, refreshCookieOf(crossSite)]).toEqual(['token_expired', null]);
    const forged = await signOut(`${sessionIdOf(jar)}.${'A'.repeat(64)}`).expect(204);
    expect(refreshCookieOf(forged)?.attributes).toContain('Max-Age=0');
    await me(jar).expect(200);

    const out = await signOut(jar.cookie).expect(204);
    expect(refreshCookieOf(out)?.attributes).toContain('Max-Age=0');
    expect((await refresh(jar).expect(401)).body.code).toBe('session_ended');
    expect((await me(jar).expect(401)).body.code).toBe('token_rejected');
    const { rows } = await db.query(`SELECT revoked_reason FROM auth_sessions WHERE id = $1`, [
      sessionIdOf(jar),
    ]);
    expect(rows).toEqual([{ revoked_reason: 'signed_out' }]);
  });

  it('the device list shows each live session and marks this one; ending another confirms it is you in place, ending your own does not', async () => {
    const cy = await person('cy');
    let laptop = await signIn(cy);
    const phone = await signIn(cy);
    const list = await as(laptop, from(app, laptop.address).get('/api/account/sessions')).expect(200);
    expect(list.headers['cache-control']).toBe('no-store');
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

    laptop = await aged(laptop, 11);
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

    const beforeConfirming = await refresh(laptop).expect(200);
    expect(beforeConfirming.headers['set-cookie']).toBeUndefined();
    for (const stale of [laptop.token, beforeConfirming.body.token as string]) {
      const holder = { ...laptop, token: stale };
      expect(
        (
          await as(
            holder,
            from(app, holder.address).delete(`/api/account/sessions/${sessionIdOf(phone)}`),
          ).expect(403)
        ).body.code,
      ).toBe('reauth_required');
      expect(
        (await as(holder, from(app, holder.address).post('/api/api-keys')).send({ name: 'ci' }).expect(403))
          .body.code,
      ).toBe('reauth_required');
    }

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

    const tablet = await aged(await signIn(cy), 30);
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
    const [two, three] = [await signIn(di), await signIn(di)];
    const here = await aged(await signIn(di), 11);
    const path = '/api/account/sessions/revoke-others';
    expect((await as(here, from(app, here.address).post(path)).expect(403)).body.code).toBe(
      'reauth_required',
    );
    const fresh = { ...here, token: (await reverify(here, di.password).expect(200)).body.token as string };
    const ended = await as(fresh, from(app, fresh.address).post(path)).expect(200);
    expect(ended.body).toEqual({ revoked: 2 });
    expect(ended.headers['cache-control']).toBe('no-store');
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
    const refusals = [
      await withKey(from(app).get('/api/account/sessions')),
      await withKey(from(app).delete(`/api/account/sessions/${crypto.randomUUID()}`)),
      await withKey(from(app).post('/api/account/sessions/revoke-others')),
      await withKey(from(app).post('/api/auth/session/reverify')).send({ password: ed.password }),
      await withKey(from(app).post('/api/auth/session/sign-out')),
      await withKey(from(app).post('/api/auth/oidc/reverify/start')).send({
        binding_hash: newBinding().bindingHash,
      }),
    ];
    expect(refusals.map((res) => [res.status, res.body.code])).toEqual(
      Array.from({ length: refusals.length }, () => [403, 'session_required']),
    );

    const jar = await aged(await signIn(ed), 11);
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
      expect(res.headers['cache-control']).toBe('no-store');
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
      const phone = await signInSso('sub-sso');
      const laptop = await aged(await signInSso('sub-sso'), 11);
      expect(decodeJwt(laptop.token)).toMatchObject({ method: 'oidc', idp: idp.issuer });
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

    it('a sign-in that found its account before a deletion marked it opens no session', async () => {
      await person('stays');
      const leaving = await person('leaving');
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
         VALUES (gen_random_uuid(), $1, $2, 'sub-leaving', 'leaving.person@example.com', now())`,
        [leaving.id, idp.issuer],
      );
      const address = clientAddress();
      const { binding, bindingHash } = newBinding();
      const started = await from(app, address)
        .post('/api/auth/oidc/start')
        .send({ binding_hash: bindingHash })
        .expect(200);
      const callback = await new OidcBrowser().authorize(
        started.body.authorize_url as string,
        REDIRECT_URI,
        'sub-leaving',
      );

      const marker = new Client({ connectionString: databaseUrl });
      await marker.connect();
      try {
        await marker.query('BEGIN');
        expect((await markDeletion(sqlOverClient(marker), leaving.id, false)).blockers).toEqual([]);
        const complete = from(app, address)
          .post('/api/auth/oidc/complete')
          .send({ code: callback.code, state: callback.state, binding, iss: callback.iss })
          .then((res) => res);
        await parkedOrSettled(complete);
        await marker.query('COMMIT');
        const res = await complete;
        expect({ status: res.status, code: res.body.code }).toEqual({ status: 401, code: 'account_deleted' });
      } finally {
        await marker.end();
      }
      expect((await db.query(`SELECT 1 FROM auth_sessions WHERE user_id = $1`, [leaving.id])).rows).toEqual(
        [],
      );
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

  it('sarati-set-password finds an account under either spelling of its domain, as a sign-in does, and never one at another mailbox the typed address lowercases to', async () => {
    const kai = await person('kai');
    const local = kai.email.slice(0, kai.email.indexOf('@'));
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [kai.id, `${local}@bücher.example`]);
    const newPassword = 'a-password-set-under-the-other-spelling';
    const set = await runCli(
      'set-password.cli.ts',
      [`${local.toUpperCase()}@XN--BCHER-KVA.example`],
      `${newPassword}\n${newPassword}\n`,
    );
    expect(set).toEqual({ code: 0, out: expect.stringContaining('Every session was signed out.') });
    await signIn({ ...kai, email: `${local}@bücher.example`, password: newPassword });

    const fin = await person('fin');
    const finLocal = fin.email.slice(0, fin.email.indexOf('@'));
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [fin.id, `${finLocal}@οδος-1.test`]);
    const elsewhere = await runCli(
      'set-password.cli.ts',
      [`${finLocal}@ΟΔΟΣ-1.test`],
      `${newPassword}\n${newPassword}\n`,
    );
    expect(elsewhere).toEqual({
      code: 1,
      out: expect.stringContaining(`No account with the email ${finLocal}@οδοσ-1.test.`),
    });
    await signIn({ ...fin, email: `${finLocal}@οδος-1.test` });
  }, 60_000);

  it("sarati-set-password, sarati-reset-two-step and sarati-sign-out by address act only on the one account that holds it confirmed: at an address only an invite vouched for, or one two accounts use, they name each account's id, standing and ways in and change nothing, and by id they reach it", async () => {
    const newPassword = 'an-operator-set-password-long-enough';
    const typed = `${newPassword}\n${newPassword}\n`;
    const scripts = ['set-password.cli.ts', 'reset-two-step.cli.ts', 'sign-out.cli.ts'];
    const refusedByAddress = async (email: string, lines: string[]): Promise<void> => {
      for (const script of scripts) {
        expect({ script, ...(await runCli(script, [email.toUpperCase()], typed)) }).toEqual({
          script,
          code: 1,
          out: [...lines, ''].join('\n'),
        });
      }
    };
    const reachedById = async (who: Account): Promise<void> => {
      expect(await runCli('set-password.cli.ts', [who.id], typed)).toEqual({
        code: 0,
        out: expect.stringContaining('Every session was signed out.'),
      });
      expect(await runCli('reset-two-step.cli.ts', [who.id])).toEqual({
        code: 0,
        out: `Two-step verification is already off for ${who.email}. Nothing changed.\n`,
      });
      expect(await runCli('sign-out.cli.ts', [who.id])).toEqual({
        code: 0,
        out: expect.stringContaining('0 session(s) ended'),
      });
    };

    const val = await insertAccount(db, 'operator-val', SSO_SECRET_KEY, { vouched: true });
    const valJar = await signIn(val);
    await refusedByAddress(val.email, [
      `The only account using ${val.email} doesn't hold it confirmed, so nothing was changed. Check who asked, then pass the account's id:`,
      `  ${val.id}  vouched for by an invite, never proven; signs in with password`,
    ]);
    await me(valJar).expect(200);
    await reachedById(val);
    await signIn({ ...val, password: newPassword });

    const cal = await person('operator-cal');
    const squat = await insertAccount(db, 'operator-cal-squat', SSO_SECRET_KEY, {
      vouched: true,
      email: cal.email,
    });
    const calJar = await signIn(cal);
    await refusedByAddress(cal.email, [
      `2 accounts use ${cal.email}, so nothing was changed. Check who asked, then pass the id of the account you mean:`,
      `  ${cal.id}  confirmed; signs in with password`,
      `  ${squat.id}  vouched for by an invite, never proven, and another account has confirmed it; signs in with nothing`,
    ]);
    await me(calJar).expect(200);
    await reachedById(cal);
    expect((await signIn({ ...cal, password: newPassword })).token).toEqual(expect.any(String));
  }, 120_000);

  it('a password sign-in that read the old password while a new one was being written opens no session', async () => {
    const jo = await person('jo');
    const writer = new Client({ connectionString: databaseUrl });
    await writer.connect();
    try {
      await writer.query('BEGIN');
      const newHash = await hashPassword('a-brand-new-password-long-enough');
      const write = { userId: jo.id, hashedPassword: newHash, via: 'operator', keepSessionId: null } as const;
      expect(
        await writePassword(sqlOverClient(writer), {
          ...write,
          secretKey: SSO_SECRET_KEY,
          openSignup: false,
        }),
      ).toBe(true);
      const login = from(app)
        .post('/api/auth/local/login')
        .send({ email: jo.email, password: jo.password })
        .then((res) => res);
      await parkedOrSettled(login);
      await writer.query('COMMIT');
      const res = await login;
      expect({ status: res.status, code: res.body.code }).toEqual({
        status: 401,
        code: 'invalid_credentials',
      });
    } finally {
      await writer.end();
    }
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL`,
      [jo.id],
    );
    expect(rows).toEqual([{ n: 0 }]);
  });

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

    await app.get(AuthSweeper).sweep();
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

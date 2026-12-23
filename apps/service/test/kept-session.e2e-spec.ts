import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { decodeJwt, SignJWT } from 'jose';
import { Client } from 'pg';
import request from 'supertest';

import { AuthSweeper } from '../src/auth/sessions/auth-sweeper';
import { insertAccount, type Account } from './support/accounts';
import { holding, type Jar, refreshCookieOf, SAME_SITE, sessionIdOf } from './support/browser-jar';
import { irNode, webhookDoc } from './support/golden-docs';
import { pause } from './support/lock-probes';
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
import { totpNow } from './support/totp';

const M060 = readFileSync(join(THIS_SERVICE, 'db/migrations/060_two_step.sql'), 'utf8');

/** An act that ends the account's other sessions and keeps the one that asks. */
interface Act {
  name: string;
  route: { method: 'POST' | 'DELETE'; path: string };
  reason: string;
  /** What the account needs before it, and the body it then sends. */
  ready: (jar: Jar, who: Account) => Promise<Record<string, unknown>>;
}

/** Whoever ends the account's other sessions keeps theirs under a new id, so a copy of it made before stops with the others (constitution row 30). */
describe('the session an act keeps (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let idp: RealIdp;
  let databaseUrl: string;
  let restoreEnv: () => void;
  let agents = 0;

  const signIn = async (who: Account): Promise<Jar> => {
    agents += 1;
    const jar = { address: clientAddress(), agent: `e2e-kept/${agents}` };
    const res = await from(app, jar.address)
      .post('/api/auth/local/login')
      .set('User-Agent', jar.agent)
      .send({ email: who.email, password: who.password })
      .expect(200);
    return holding({ ...jar, token: '', cookie: '' }, res);
  };
  const as = (jar: Jar, req: request.Test): request.Test =>
    req.set('Authorization', `Bearer ${jar.token}`).set('User-Agent', jar.agent);
  const refresh = (jar: Jar, cookie = jar.cookie): request.Test =>
    from(app, jar.address)
      .post('/api/auth/session/refresh')
      .set('User-Agent', jar.agent)
      .set('Cookie', `sarati_refresh=${cookie}`)
      .set(SAME_SITE);
  const me = (jar: Jar): request.Test => as(jar, from(app, jar.address).get('/api/auth/me'));
  const rowOf = async (id: string): Promise<Record<string, unknown> | undefined> =>
    (await db.query(`SELECT * FROM auth_sessions WHERE id = $1`, [id])).rows[0] as
      Record<string, unknown> | undefined;
  const liveIdsOf = async (who: Account): Promise<string[]> =>
    (
      await db.query<{ id: string }>(
        `SELECT id FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at`,
        [who.id],
      )
    ).rows.map((row) => row.id);

  const person = async (label: string): Promise<Account> => {
    const account = await insertAccount(db, label, SSO_SECRET_KEY);
    await db.query(`DELETE FROM auth_sessions WHERE user_id = $1`, [account.id]);
    return account;
  };
  const connect = (who: Account, subject: string): Promise<unknown> =>
    db.query(
      `INSERT INTO user_identities (id, user_id, issuer, subject, created_at) VALUES (gen_random_uuid(), $1, $2, $3, now())`,
      [who.id, idp.issuer, subject],
    );

  const ACTS: Act[] = [
    {
      name: 'signing out of every other device',
      route: { method: 'POST', path: '/api/account/sessions/revoke-others' },
      reason: 'others_revoked',
      ready: () => Promise.resolve({}),
    },
    {
      name: 'changing the password',
      route: { method: 'POST', path: '/api/account/password' },
      reason: 'password_changed',
      ready: (_jar, who) =>
        Promise.resolve({ current_password: who.password, new_password: 'a-new-password-for-this-account' }),
    },
    {
      name: 'turning two-step on',
      route: { method: 'POST', path: '/api/account/two-step/totp/confirm' },
      reason: 'others_revoked',
      ready: async (jar) => {
        const started = await as(jar, from(app, jar.address).post('/api/account/two-step/totp')).expect(200);
        return { code: totpNow(started.body.secret as string) };
      },
    },
    {
      name: 'disconnecting a provider',
      route: { method: 'DELETE', path: '/api/auth/oidc/link' },
      reason: 'provider_disconnected',
      ready: async (jar, who) => {
        await connect(who, `sub-${who.id}`);
        // It ends the sessions that provider opened, so every other one here is one of them.
        await db.query(
          `UPDATE auth_sessions SET method = 'oidc', idp = $3 WHERE user_id = $1 AND id <> $2::uuid`,
          [who.id, sessionIdOf(jar), idp.issuer],
        );
        return {};
      },
    },
  ];
  const send = (act: Act, jar: Jar, body: Record<string, unknown>, key?: string): request.Test => {
    const at = from(app, jar.address);
    const req = act.route.method === 'POST' ? at.post(act.route.path) : at.delete(act.route.path);
    return as(jar, key ? req.set('Idempotency-Key', key) : req).send(body);
  };

  /** Resolves once `count` requests of this suite wait on a lock. */
  const waitingOnLocks = async (count: number): Promise<void> => {
    for (let i = 0; i < 400; i += 1) {
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows[0]!.n >= count) return;
      await pause(10);
    }
    throw new Error(`fewer than ${count} requests waited on a lock`);
  };
  /** Runs `during` while another connection holds what `lock` locks, then lets it go. */
  const whileHeld = async (lock: string, params: unknown[], during: () => Promise<void>): Promise<void> => {
    const holder = new Client({ connectionString: databaseUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(lock, params);
      await during();
      await holder.query('COMMIT');
    } finally {
      await holder.end();
    }
  };

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    idp = await startRealIdp({
      redirectUri: REDIRECT_URI,
      accounts: { 'sub-holder': { email: 'holder@example.com', email_verified: true, name: 'Holder' } },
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

  describe.each(ACTS)('$name', (act) => {
    it('gives it a new id and cookie and refuses every copy of the old ones at once, while nothing else about it changes', async () => {
      const who = await person('kept');
      const [first, other] = [await signIn(who), await signIn(who)];
      const here = holding(first, await refresh(first).expect(200));
      const body = await act.ready(here, who);
      const before = (await rowOf(sessionIdOf(here)))!;

      const res = await send(act, here, body).expect(200);
      const kept = holding(here, res);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(sessionIdOf(kept)).not.toBe(sessionIdOf(here));
      expect(kept.cookie.split('.')[0]).toBe(sessionIdOf(kept));
      expect(JSON.stringify(res.body)).not.toContain(kept.cookie.split('.')[1]!);
      expect(decodeJwt(kept.token).iat).toBe(decodeJwt(here.token).iat);

      expect(await rowOf(sessionIdOf(here))).toBeUndefined();
      expect(await rowOf(sessionIdOf(kept))).toEqual({
        ...before,
        id: sessionIdOf(kept),
        refresh_hash: expect.not.stringMatching(String(before.refresh_hash)),
        previous_refresh_hash: null,
        previous_authenticated_at: null,
        rotated_at: expect.any(Date),
      });
      expect(await rowOf(sessionIdOf(other))).toMatchObject({
        revoked_reason: act.reason,
        revoked_at: expect.any(Date),
      });

      expect((await me(here).expect(401)).body.code).toBe('token_rejected');
      for (const copy of [first.cookie, here.cookie]) {
        const refused = await refresh(here, copy).expect(401);
        expect(refused.body.code).toBe('session_ended');
        // The browser may hold the new cookie by now, which a clearing answer would wipe.
        expect(refreshCookieOf(refused)).toBeNull();
      }
      await from(app, here.address)
        .post('/api/auth/session/sign-out')
        .set('Cookie', `sarati_refresh=${here.cookie}`)
        .set(SAME_SITE)
        .expect(204);
      await me(other).expect(401);

      await me(kept).expect(200);
      expect(sessionIdOf(holding(kept, await refresh(kept).expect(200)))).toBe(sessionIdOf(kept));
      expect(await liveIdsOf(who)).toEqual([sessionIdOf(kept)]);
    });

    it('refuses a copy that asked first and waited for it, and the owner stays signed in', async () => {
      const who = await person('waited');
      const here = await signIn(who);
      const body = await act.ready(here, who);
      let acted: request.Response | undefined;
      let waited: request.Response | undefined;
      let settled: Promise<unknown> = Promise.resolve();
      await whileHeld(
        `SELECT 1 FROM auth_sessions WHERE id = $1 FOR UPDATE`,
        [sessionIdOf(here)],
        async () => {
          const acting = send(act, here, body).then((res) => (acted = res));
          await waitingOnLocks(1);
          const asking = refresh(here).then((res) => (waited = res));
          await waitingOnLocks(2);
          settled = Promise.all([acting, asking]);
        },
      );
      await settled;
      expect(acted!.status).toBe(200);
      expect({ status: waited!.status, set: refreshCookieOf(waited!) }).toEqual({ status: 401, set: null });
      await refresh(holding(here, acted!)).expect(200);
    });

    it('keeps no token for an Idempotency-Key: a replay is refused, as is one an earlier release kept once migration 060 ran, which run again changes nothing', async () => {
      const who = await person('replayed');
      const here = await signIn(who);
      const body = await act.ready(here, who);
      const kept = holding(here, await send(act, here, body, 'this-build').expect(200));
      await db.query(
        `INSERT INTO idempotency_keys (id, user_id, idempotency_key, method, path, status_code, response_body, completed, created_at)
         VALUES (gen_random_uuid(), $1, 'earlier-release', $2, $3, 200, 'null', true, now())`,
        [who.id, act.route.method, act.route.path],
      );
      const answers = async () =>
        (
          await db.query<{ idempotency_key: string; status_code: number; response_body: unknown }>(
            `SELECT idempotency_key, status_code, response_body FROM idempotency_keys WHERE user_id = $1 ORDER BY 1 DESC`,
            [who.id],
          )
        ).rows;
      const refusal = {
        status_code: 409,
        response_body: expect.objectContaining({ code: 'answer_shown_once' }),
      };

      const [own] = await answers();
      expect(own).toEqual({ idempotency_key: 'this-build', ...refusal });
      expect(Object.keys(own!.response_body as object).sort()).toEqual(['code', 'detail']);
      await db.query(M060);
      const migrated = await answers();
      expect(migrated).toEqual([own, { idempotency_key: 'earlier-release', ...refusal }]);
      await db.query(M060);
      expect(await answers()).toEqual(migrated);

      for (const key of ['this-build', 'earlier-release']) {
        const replay = await send(act, kept, body, key).expect(409);
        expect(replay.body.code).toBe('answer_shown_once');
        expect(refreshCookieOf(replay)).toBeNull();
      }
      await me(kept).expect(200);
    });
  });

  it('two devices that sign each other out at the same moment take turns: one stays, and the other ends nothing', async () => {
    const who = await person('both');
    const jars = [await signIn(who), await signIn(who)];
    let answers: request.Response[] = [];
    let settled: Promise<unknown> = Promise.resolve();
    await whileHeld(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [who.id], async () => {
      const asked = jars.map((jar) => send(ACTS[0]!, jar, {}).then((res) => res));
      await waitingOnLocks(2);
      settled = Promise.all(asked).then((all) => (answers = all));
    });
    await settled;
    expect(answers.map((res) => res.status).sort()).toEqual([200, 401]);
    const won = answers.findIndex((res) => res.status === 200);
    expect(answers[1 - won]!.body.code).toBe('session_ended');
    expect(await liveIdsOf(who)).toEqual([sessionIdOf(holding(jars[won]!, answers[won]!))]);
  });

  describe('confirming it is you at a provider, under way in another tab', () => {
    const start = (jar: Jar, bindingHash: string): request.Test =>
      as(jar, from(app, jar.address).post('/api/auth/oidc/reverify/start')).send({
        binding_hash: bindingHash,
      });
    let holder: Account;

    beforeAll(async () => {
      holder = await person('confirming');
      await connect(holder, 'sub-holder');
    });

    it('goes on with the session under its new id, and a copy of the old one cannot finish it', async () => {
      const here = await signIn(holder);
      const { binding, bindingHash } = newBinding();
      const started = await start(here, bindingHash).expect(200);
      const kept = holding(here, await send(ACTS[0]!, here, {}).expect(200));
      const callback = await new OidcBrowser().authorize(
        started.body.authorize_url as string,
        REDIRECT_URI,
        'sub-holder',
      );
      const complete = (jar: Jar): request.Test =>
        as(jar, from(app, jar.address).post('/api/auth/oidc/reverify/complete')).send({
          code: callback.code,
          state: callback.state,
          binding,
          iss: callback.iss,
        });
      expect((await complete(here).expect(401)).body.code).toBe('token_rejected');
      const confirmed = holding(kept, await complete(kept).expect(200));
      expect(sessionIdOf(confirmed)).toBe(sessionIdOf(kept));
    }, 60_000);

    it('begun at the very moment the id changes is refused as a session that ended, leaving no flow behind', async () => {
      const here = await signIn(holder);
      let acted: request.Response | undefined;
      let begun: request.Response | undefined;
      let settled: Promise<unknown> = Promise.resolve();
      await whileHeld(
        `SELECT 1 FROM auth_sessions WHERE id = $1 FOR UPDATE`,
        [sessionIdOf(here)],
        async () => {
          const acting = send(ACTS[0]!, here, {}).then((res) => (acted = res));
          await waitingOnLocks(1);
          const beginning = start(here, newBinding().bindingHash).then((res) => (begun = res));
          await waitingOnLocks(2);
          settled = Promise.all([acting, beginning]);
        },
      );
      await settled;
      expect(acted!.status).toBe(200);
      expect({ status: begun!.status, code: begun!.body.code }).toEqual({
        status: 401,
        code: 'session_ended',
      });
      const { rows } = await db.query(
        `SELECT 1 FROM oidc_login_states WHERE session_id IS NOT NULL AND spent_at IS NULL AND user_id = $1`,
        [holder.id],
      );
      expect(rows).toEqual([]);
    });
  });

  it('a cookie of a session that ended, or whose way in is off, is still cleared, until its row is swept', async () => {
    const who = await person('ended');
    const [here, gone, off] = [await signIn(who), await signIn(who), await signIn(await person('off'))];
    await db.query(
      `UPDATE auth_sessions SET method = 'oidc', idp = 'https://idp.retired.example' WHERE id = $1`,
      [sessionIdOf(off)],
    );
    expect(refreshCookieOf(await refresh(off).expect(401))?.attributes).toContain('Max-Age=0');
    await send(ACTS[0]!, here, {}).expect(200);
    expect(refreshCookieOf(await refresh(gone).expect(401))?.attributes).toContain('Max-Age=0');
    await db.query(
      `UPDATE auth_sessions SET revoked_at = now() - interval '2 days', expires_at = now() - interval '2 days' WHERE id = $1`,
      [sessionIdOf(gone)],
    );
    await app.get(AuthSweeper).sweep();
    expect(refreshCookieOf(await refresh(gone).expect(401))).toBeNull();
  });

  describe('an access token refused at the door', () => {
    /** What every table holds, so any write at all shows. */
    const everything = async (): Promise<Record<string, string | null>> => {
      const { rows: tables } = await db.query<{ name: string }>(
        `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
          WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`,
      );
      expect(tables.length).toBeGreaterThan(30);
      const held: Record<string, string | null> = {};
      for (const { name } of tables) {
        const { rows } = await db.query<{ sum: string | null }>(
          `SELECT md5(string_agg(row::text, '|' ORDER BY row::text)) AS sum FROM ${name} row`,
        );
        held[name] = rows[0]!.sum;
      }
      return held;
    };

    it.each(['token_rejected', 'token_expired'])(
      'as %s did nothing: a run, a save and a publish sent again with the new one, under the same Idempotency-Key, each happen once',
      async (code) => {
        const who = await person('door');
        const here = await signIn(who);
        const http = (jar: Jar, path: string): request.Test => as(jar, from(app, jar.address).post(path));
        const deployed = await http(here, '/api/deploy')
          .send({ workflow_json: webhookDoc('door'), live: false })
          .expect(201);
        const workflow = `/api/workflows/${deployed.body.workflow_id as string}`;
        const kept = holding(here, await send(ACTS[0]!, here, {}).expect(200));
        const { iat, ...claims } = decodeJwt(kept.token);
        const lapsed = await new SignJWT(claims)
          .setProtectedHeader({ alg: 'HS256' })
          .setIssuedAt(iat)
          .setExpirationTime(Math.floor(Date.now() / 1000) - 1)
          .sign(new TextEncoder().encode(SSO_SECRET_KEY));
        const refused = code === 'token_rejected' ? here : { ...kept, token: lapsed };
        const added = irNode('added', 'orchestr:code', { language: 'js', code: 'return 1;' });
        const asks = [
          { path: '/api/runs/from-ir', body: { workflow_ir: webhookDoc('door') } },
          {
            path: `${workflow}/commit`,
            body: { workflow_ir: { ...webhookDoc('door'), nodes: [...webhookDoc('door').nodes, added] } },
          },
          { path: `${workflow}/publish`, body: {} },
        ];

        const before = await everything();
        for (const { path, body } of asks) {
          const answer = await http(refused, path)
            .set('Idempotency-Key', `door-${path}`)
            .send(body)
            .expect(401);
          expect(answer.body.code).toBe(code);
        }
        expect(await everything()).toEqual(before);

        const counts = async (): Promise<unknown> =>
          (
            await db.query(
              `SELECT (SELECT count(*)::int FROM runtime_runs) AS runs,
                      (SELECT count(*)::int FROM workflow_versions) AS versions,
                      (SELECT count(*)::int FROM idempotency_keys) AS keys`,
            )
          ).rows[0];
        const had = (await counts()) as { runs: number; versions: number; keys: number };
        for (const { path, body } of asks) {
          const answer = await http(kept, path).set('Idempotency-Key', `door-${path}`).send(body);
          expect({ path, ok: answer.status < 300, body: answer.body.detail }).toEqual({
            path,
            ok: true,
            body: undefined,
          });
        }
        expect(await counts()).toEqual({
          runs: had.runs + 1,
          versions: had.versions + 1,
          keys: had.keys + 3,
        });
      },
    );
  });
});

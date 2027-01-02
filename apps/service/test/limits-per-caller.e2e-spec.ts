import { createHash, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { SignJWT } from 'jose';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { REFUSED_TOKENS_PER_MINUTE } from '../src/auth/request-limits';
import { LOCAL_ISSUER } from '../src/auth/sessions/access-token';
import { configureApp } from '../src/bootstrap';
import type { EnvConfig } from '../src/config/env.config';
import { mintSecret, SECRET_PREFIX } from '../src/mcp-auth/secrets';
import {
  REFUSED_TOKEN_REQUESTS_PER_MINUTE,
  TOKENS_PER_AGENT_PER_MINUTE,
} from '../src/mcp-auth/token-request-limits';
import { type Account, insertAccount, sessionFor } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { ir, irEdge, irNode } from './support/golden-docs';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'limits-per-caller-e2e-secret-key-for-hs256';
const LIMIT = 6;
const MCP_LIMIT = 4;
const ENV = {
  PGBOSS_ENABLED: 'false',
  DBOS_ENABLED: 'false',
  MOCK_AUTH: 'false',
  LOCAL_AUTH_ENABLED: 'true',
  SECRET_KEY,
  TRUST_PROXY_HOPS: '1',
  THROTTLE_LIMIT: String(LIMIT),
  MCP_CALLS_PER_MINUTE: String(MCP_LIMIT),
  PUBLIC_BASE_URL: 'http://127.0.0.1:8001',
  FRONTEND_URL: 'http://127.0.0.1:3998',
};
const RESOURCE = `${ENV.PUBLIC_BASE_URL}/mcp`;
const WAIT = /^Too many requests\. Try again in \d+ seconds?\.$/;
const WAIT_TOGETHER =
  /^Too many requests from your assistants and keys together\. Try again in \d+ seconds?\.$/;

const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');
const sidOf = (session: string): string =>
  (JSON.parse(Buffer.from(session.split('.')[1]!, 'base64url').toString()) as { sid: string }).sid;
const times = <T>(n: number, value: T): T[] => Array<T>(n).fill(value);

describe('rate limits per person, session, key and agent (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let addresses = 0;
  const newAddress = (): string => `203.0.${Math.floor((addresses += 1) / 250)}.${(addresses % 250) + 1}`;

  interface Ask {
    from?: string;
    path?: string;
    method?: 'get' | 'post' | 'delete' | 'patch';
    body?: object;
  }
  const ask = (token: string | null, { from, path, method, body }: Ask = {}): request.Test => {
    const req = request(app.getHttpServer())
      [method ?? 'get'](path ?? '/api/workflows')
      .set('X-Forwarded-For', from ?? newAddress());
    if (token) void req.set('Authorization', `Bearer ${token}`);
    return body ? req.send(body) : req;
  };
  /** The statuses of `count` requests, one after another. */
  const statuses = async (count: number, token: string | null, how: Ask = {}): Promise<number[]> => {
    const seen: number[] = [];
    for (let i = 0; i < count; i++) seen.push((await ask(token, how)).status);
    return seen;
  };
  const tools = (token: string, from?: string): request.Test =>
    ask(token, {
      from,
      path: '/mcp',
      method: 'post',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    }).set('Accept', 'application/json, text/event-stream');

  const person = (label: string): Promise<Account> => insertAccount(db, label, SECRET_KEY);
  const keyOf = (who: Account): Promise<string> => insertApiKey(db, who.id, who.personalOrg);

  const connectAgent = async (
    who: Account,
    { expired = false } = {},
  ): Promise<{ access: string; refresh: string; client: string }> => {
    const [grant, client] = [randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO agent_oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, 'E2E agent', '[]'::json)`,
      [client],
    );
    await db.query(
      `INSERT INTO agent_grants (id, user_id, org_id, client_id, client_name, scopes, resource, redirect_uri,
                                 code_challenge, code_hash, code_expires_at, code_redeemed_at)
       VALUES ($1, $2, $3, $4, 'E2E agent', '["workflow:read"]'::json, $5, 'http://127.0.0.1:1/callback', 'x', $6, now(), now())`,
      [grant, who.id, who.personalOrg, client, RESOURCE, hashOf(grant)],
    );
    const access = mintSecret(SECRET_PREFIX.access);
    const refresh = mintSecret(SECRET_PREFIX.refresh);
    for (const [kind, token, minutes] of [
      ['access', access, expired ? -1 : 60],
      ['refresh', refresh, 60],
    ] as const) {
      await db.query(
        `INSERT INTO agent_tokens (token_hash, grant_id, kind, expires_at)
         VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
        [hashOf(token), grant, kind, minutes],
      );
    }
    return { access, refresh, client };
  };
  const refreshAs = (client: string, token: string, from: string): request.Test =>
    request(app.getHttpServer())
      .post('/api/oauth/token')
      .set('X-Forwarded-For', from)
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: token, client_id: client, resource: RESOURCE });

  const endSessions = (who: Account): Promise<unknown> =>
    db.query(
      `UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'signed_out' WHERE user_id = $1`,
      [who.id],
    );

  /** What `send(i)` answers for each `i` below `count`, twenty at a time. */
  const inBursts = async <T>(count: number, send: (i: number) => PromiseLike<T>): Promise<T[]> => {
    const answers: T[] = [];
    for (let i = 0; i < count; i += 20) {
      const burst = Array.from({ length: Math.min(20, count - i) }, (_, n) => send(i + n));
      answers.push(...(await Promise.all(burst)));
    }
    return answers;
  };

  /** How many queries the service sent the database while `act` ran. */
  const queriesDuring = async (act: () => Promise<unknown>): Promise<number> => {
    const spy = jest.spyOn(app.get(DataSource), 'createQueryRunner');
    await act();
    const count = spy.mock.calls.length;
    spy.mockRestore();
    return count;
  };
  /** Spends every place `from` has for refused tokens, on junk no query is made for. */
  const spendPlaces = (from: string): Promise<unknown> =>
    inBursts(REFUSED_TOKENS_PER_MINUTE, (i) => ask(`junk-${i}`, { from }).expect(401));
  /** An address of its own for each `i` in one /64, which one subscriber is handed whole. */
  const inSubnet = (subnet: string, i: number): string => `2001:db8:0:${subnet}::${(i + 1).toString(16)}`;

  const boot = async (): Promise<INestApplication> => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const booted = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(booted);
    await booted.init();
    await listenOnLoopback(booted);
    return booted;
  };

  beforeAll(async () => {
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    Object.assign(process.env, { ...ENV, DATABASE_URL: databaseUrl });
    app = await boot();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    for (const name of Object.keys(ENV)) delete process.env[name];
    process.env.DATABASE_URL = ADMIN_URL;
  });

  describe('whose count a request is', () => {
    it('gives each of the people behind one address their own', async () => {
      const office = newAddress();
      const [ana, ben] = [await person('ana'), await person('ben')];

      expect(await statuses(LIMIT + 1, ana.session, { from: office })).toEqual([...times(LIMIT, 200), 429]);
      expect(await statuses(LIMIT, ben.session, { from: office })).toEqual(times(LIMIT, 200));
    });

    it('follows one person across addresses and sessions', async () => {
      const ana = await person('ana');
      const second = await sessionFor(db, ana.id, SECRET_KEY);

      expect(await statuses(LIMIT - 1, ana.session)).toEqual(times(LIMIT - 1, 200));
      expect(await statuses(2, second)).toEqual([200, 429]);
      const refused = await ask(ana.session).expect(429);
      expect(refused.body.detail).toMatch(WAIT);
      expect(refused.headers['retry-after']).toBe(String(refused.body.retry_after_s));
    });

    it('stops a runaway key without touching its owner’s browser or, until their total, their other keys', async () => {
      const ana = await person('ana');
      const [runaway, second, third] = [await keyOf(ana), await keyOf(ana), await keyOf(ana)];

      expect(await statuses(3 * LIMIT, runaway)).toEqual([...times(LIMIT, 200), ...times(2 * LIMIT, 429)]);
      expect((await ask(runaway).expect(429)).body.detail).toMatch(WAIT);
      expect(await statuses(LIMIT, second)).toEqual(times(LIMIT, 200));
      // The first is counted and refused, the second refused from memory, in the same words.
      expect((await ask(third).expect(429)).body.detail).toMatch(WAIT_TOGETHER);
      expect((await ask(third).expect(429)).body.detail).toMatch(WAIT_TOGETHER);
      expect(await statuses(LIMIT, ana.session)).toEqual(times(LIMIT, 200));
    });

    it('counts /mcp by the operator’s number, the same way, and says so in the same words', async () => {
      const ana = await person('ana');
      const [first, second] = [await connectAgent(ana), await connectAgent(ana)];
      const third = await keyOf(ana);

      for (let i = 0; i < MCP_LIMIT; i++) await tools(first.access).expect(200);
      expect((await tools(first.access).expect(429)).body.detail).toMatch(WAIT);
      for (let i = 0; i < MCP_LIMIT; i++) await tools(second.access).expect(200);
      expect((await tools(third).expect(429)).body.detail).toMatch(WAIT_TOGETHER);
      await tools(ana.session).expect(200);
    });

    it('sets no limit on /mcp while the operator’s number is 0, and tells an agent the number in force', async () => {
      const env = app.get(ConfigService<{ env: EnvConfig }, true>).get('env', { infer: true });
      const stated = async (key: string): Promise<unknown> => {
        const res = await ask(key, {
          path: '/mcp',
          method: 'post',
          body: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'orchestr_context', arguments: {} },
          },
        }).set('Accept', 'application/json, text/event-stream');
        const message = /^data: (.*)$/m.exec(res.text)?.[1] ?? res.text;
        return (JSON.parse(message) as { result: { structuredContent: { limits: unknown } } }).result
          .structuredContent.limits;
      };
      const key = await keyOf(await person('ana'));
      expect(await stated(key)).toEqual({ calls_per_minute: MCP_LIMIT });
      env.mcpCallsPerMinute = 0;
      try {
        for (let i = 0; i < 3 * MCP_LIMIT; i++) await tools(key).expect(200);
        expect(await stated(key)).toEqual({ calls_per_minute: null });
      } finally {
        env.mcpCallsPerMinute = MCP_LIMIT;
      }
    });

    it('gives the run list and an open run room for several polling tabs', async () => {
      const ana = await person('ana');
      const list = await ask(ana.session, { path: '/api/runs' }).expect(200);
      const run = await ask(ana.session, { path: `/api/runs/${randomUUID()}` });
      expect([list, run].map((res) => res.headers['x-ratelimit-limit'])).toEqual(['240', '240']);
    });

    it('starts as many workflows as the operator’s number allows, a key having one count from every address', async () => {
      const ana = await person('ana');
      const workflow_json = {
        ...ir(
          [
            irNode('trigger', 'orchestr:tool_trigger', { tool_name: 'hi', description: 'Hi', inputs: [] }),
            irNode('hello', 'text.concat', { texts: ['hello', 'there'], separator: ' ' }),
          ],
          [irEdge('trigger', 'hello')],
        ),
        name: 'Says hello',
      };
      const deploy = { path: '/api/deploy', method: 'post', body: { workflow_json } } as const;
      const deployed = await ask(ana.session, deploy).expect(201);
      const { workflow_id: id } = deployed.body as { workflow_id: string };
      const start = { path: `/api/workflows/${id}/invoke`, method: 'post', body: { arguments: {} } } as const;
      const servers = times(5, 0).map(newAddress);
      const key = await keyOf(ana);

      const usual = app;
      const raised = 70;
      process.env.THROTTLE_LIMIT = String(raised);
      const roomier = await boot();
      try {
        app = roomier;
        const started = await inBursts(raised, (i) => ask(key, { ...start, from: servers[i % 5] }));
        expect(new Set(started.map((res) => res.status))).toEqual(new Set([200]));
        expect(new Set(started.map((res) => (res.body as { run_id: string }).run_id)).size).toBe(raised);
        await ask(key, { ...start, from: servers[0] }).expect(429);
      } finally {
        app = usual;
        process.env.THROTTLE_LIMIT = ENV.THROTTLE_LIMIT;
        await roomier.close();
      }
      expect(await statuses(LIMIT + 1, key, start)).toEqual([...times(LIMIT, 200), 429]);
    });

    it('counts a request with no credential by its address', async () => {
      expect(await statuses(LIMIT + 1, null, { from: newAddress() })).toEqual([...times(LIMIT, 401), 429]);
    });

    it('lets an office behind one address open the sign-in screen 300 times a minute', async () => {
      const signInScreen = { path: '/api/auth/local/status', from: newAddress() };
      expect(await statuses(301, null, signInScreen)).toEqual([...times(300, 200), 429]);
    });
  });

  describe('a stolen session', () => {
    const LONG_AGO = { verifiedAgoMs: 24 * 60 * 60_000 };
    const sessionOnly = [
      ['their profile', { path: '/api/auth/me' }],
      ['the session list', { path: '/api/account/sessions' }],
      ['account deletion', { path: '/api/account/deletion' }],
      ['the key list', { path: '/api/api-keys' }],
      ['the connected agents', { path: '/api/connected-agents' }],
    ] as const;
    it.each(sessionOnly)('cannot use up the owner’s requests to %s', async (_name, how) => {
      const ana = await person('ana');
      const stolen = await sessionFor(db, ana.id, SECRET_KEY, LONG_AGO);
      const from = newAddress();
      expect(await statuses(LIMIT + 1, stolen, { ...how, from })).toEqual([...times(LIMIT, 200), 429]);
      expect(await statuses(1, ana.session, { ...how, from })).toEqual([200]);
      expect(await statuses(1, ana.session, how)).toEqual([200]);
    });

    const revokeOthers = { path: '/api/account/sessions/revoke-others', method: 'post' } as const;
    /** A route `flood` leaves alone: past a limit even an ended session is told to wait. */
    const untouched = { path: '/api/api-keys' };
    /** Uses up, with `stolen`, its requests to every step that ends it, and its person's own; it gives no wrong password, ten of which refuse the owner's too. */
    const flood = async (stolen: string, from: string): Promise<void> => {
      const post = { method: 'post', body: {}, from } as const;
      for (const how of [
        { from },
        { path: '/api/auth/me', from },
        { path: '/api/account/sessions', from },
        { ...revokeOthers, from },
        { path: '/api/auth/session/reverify', ...post },
        { path: '/api/account/password', ...post },
      ]) {
        expect((await statuses(11, stolen, how)).at(-1)).toBe(429);
      }
    };

    it('with its requests to every step used up leaves an owner who signed in long ago theirs to end it', async () => {
      const ana = await person('ana');
      const [stolen, own] = [
        await sessionFor(db, ana.id, SECRET_KEY, LONG_AGO),
        await sessionFor(db, ana.id, SECRET_KEY, { verifiedAgoMs: 60 * 60_000 }),
      ];
      await flood(stolen, newAddress());

      const from = newAddress();
      await ask(own, { from }).expect(429);
      await ask(null, { path: '/api/auth/local/status', from }).expect(200);
      await ask(own, { path: '/api/auth/me', from }).expect(200);
      await ask(own, { path: '/api/account/sessions', from }).expect(200);
      expect((await ask(own, { ...revokeOthers, from }).expect(403)).body.code).toBe('reauth_required');
      const confirmed = await ask(own, {
        path: '/api/auth/session/reverify',
        method: 'post',
        body: { password: ana.password },
        from,
      }).expect(200);
      const { token } = confirmed.body as { token: string };
      expect((await ask(token, { ...revokeOthers, from }).expect(200)).body.revoked).toBe(2);
      await ask(stolen, untouched).expect(401);
    });

    it('with its requests to every step used up leaves the owner the password change that ends it', async () => {
      const ana = await person('ana');
      const stolen = await sessionFor(db, ana.id, SECRET_KEY, LONG_AGO);
      await flood(stolen, newAddress());
      const body = { current_password: ana.password, new_password: `new-${randomUUID()}` };
      await ask(ana.session, { path: '/api/account/password', method: 'post', body }).expect(200);
      await ask(stolen, untouched).expect(401);
    });

    it('on the owner’s own address still cannot stop one who signed in just now from ending it', async () => {
      const ana = await person('ana');
      const stolen = await sessionFor(db, ana.id, SECRET_KEY, LONG_AGO);
      const from = newAddress();
      await flood(stolen, from);
      await ask(ana.session, { path: '/api/account/sessions', from }).expect(200);
      await ask(ana.session, { ...revokeOthers, from }).expect(200);
      await ask(stolen, untouched).expect(401);
    });

    it('gets no fresh count without the password: renewed, it is the same session', async () => {
      const ana = await person('ana');
      const signIn = { path: '/api/auth/local/login', method: 'post' } as const;
      const signedIn = await ask(null, { ...signIn, body: { email: ana.email, password: ana.password } });
      const stolen = signedIn.body as { token: string };
      const cookie = signedIn.headers['set-cookie']![0]!.split(';')[0]!;
      const me = { path: '/api/auth/me' };
      expect((await statuses(LIMIT + 1, stolen.token, me)).at(-1)).toBe(429);

      // A token renewed within the second it was issued in is the same one.
      await new Promise((next) => setTimeout(next, 1_100));
      const renewed = await ask(null, { path: '/api/auth/session/refresh', method: 'post' })
        .set('Cookie', cookie)
        .set('Sec-Fetch-Site', 'same-origin')
        .expect(200);
      const { token } = renewed.body as { token: string };
      expect(token).not.toBe(stolen.token);
      expect(sidOf(token)).toBe(sidOf(stolen.token));
      await ask(token, me).expect(429);
      await ask(null, { ...signIn, body: { email: ana.email, password: 'not-their-password' } }).expect(401);
      await ask(await sessionFor(db, ana.id, SECRET_KEY, LONG_AGO), me).expect(200);
    });

    it('gets no fresh count from the new id that ending the other sessions gives it', async () => {
      const ana = await person('ana');
      const me = { path: '/api/auth/me' };
      let stolen = ana.session;
      expect((await statuses(LIMIT + 1, stolen, me)).at(-1)).toBe(429);

      const seen: number[] = [];
      for (let i = 0; i <= LIMIT; i++) {
        const res = await ask(stolen, revokeOthers);
        seen.push(res.status);
        if (res.status !== 200) break;
        const { token } = res.body as { token: string };
        expect(sidOf(token)).not.toBe(sidOf(stolen));
        stolen = token;
      }
      expect(seen).toEqual([...times(LIMIT, 200), 429]);
      await ask(stolen, me).expect(429);
    });

    it('that has used up its tries leaves the owner theirs to re-verify and end it', async () => {
      const ana = await person('ana');
      const stolen = await sessionFor(db, ana.id, SECRET_KEY, LONG_AGO);
      const reverify = { path: '/api/auth/session/reverify', method: 'post', body: {} } as const;
      expect((await statuses(11, stolen, { ...reverify, from: newAddress() })).at(-1)).toBe(429);

      const owner = await ask(ana.session, { ...reverify, body: { password: ana.password } }).expect(200);
      const { token } = owner.body as { token: string };
      await ask(token, { path: `/api/account/sessions/${sidOf(stolen)}`, method: 'delete' }).expect(204);
      await ask(stolen).expect(401);
    });

    const costly = [
      ['re-verify', '/api/auth/session/reverify', 10],
      ['a password change', '/api/account/password', 10],
      ['an email change', '/api/account/email', 5],
      ['an email change’s resend', '/api/account/email/resend', 3],
    ] as const;
    it.each(costly)('and any other on its address share the tries at %s', async (_name, path, limit) => {
      const from = newAddress();
      const [ana, ben] = [await person('ana'), await person('ben')];
      const how = { path, from, method: 'post', body: {} } as const;
      expect(await statuses(limit, ana.session, how)).not.toContain(429);
      expect(await statuses(1, ben.session, how)).toEqual([429]);
      expect(await statuses(1, ben.session, { ...how, from: newAddress() })).not.toContain(429);
    });
  });

  describe('sign-out', () => {
    const signOut = { path: '/api/auth/session/sign-out', method: 'post' } as const;
    it('counts by address alone, so a person past their limit elsewhere still signs out', async () => {
      const ana = await person('ana');
      expect((await statuses(LIMIT + 1, ana.session)).at(-1)).toBe(429);
      await ask(ana.session, signOut).expect(204);

      const from = newAddress();
      for (let i = 0; i < LIMIT; i++) {
        await ask((await person('ben')).session, { ...signOut, from }).expect(204);
      }
      await ask((await person('cleo')).session, { ...signOut, from }).expect(429);
    });
  });

  describe('a flood of refused tokens from one address', () => {
    it('is refused without a query once its places are spent, while everyone known there gets through', async () => {
      const from = newAddress();
      const ana = await person('ana');
      const [known, unseen, agent] = [await keyOf(ana), await keyOf(ana), await connectAgent(ana)];
      await ask(known, { from }).expect(200);
      await tools(agent.access, from).expect(200);
      await spendPlaces(from);

      const flood = (token: (i: number) => string): Promise<unknown> =>
        inBursts(50, (i) => ask(token(i), { from }).expect(429));
      expect(await queriesDuring(() => flood((i) => `ork_guess_${i}`))).toBe(0);
      expect(await queriesDuring(() => flood((i) => `sat_guess_${i}`))).toBe(0);
      expect(await queriesDuring(() => flood((i) => `eyJ.guess.${i}`))).toBe(0);

      await ask(await sessionFor(db, ana.id, SECRET_KEY), { from }).expect(200);
      await ask(known, { from }).expect(200);
      await tools(agent.access, from).expect(200);
      expect((await ask(unseen, { from }).expect(429)).body.detail).toMatch(WAIT);
      await ask(unseen).expect(200);
    });

    it('is not made by accepted tokens: a burst with one not seen before costs its address nothing', async () => {
      const from = newAddress();
      const key = await keyOf(await person('ana'));
      await Promise.all(times(20, 0).map(() => ask(key, { from, path: '/api/runs' }).expect(200)));
      await spendPlaces(from);
      await ask('junk', { from }).expect(429);
    });

    it('cannot be made of one ended session: replayed past the places, it reaches no query', async () => {
      const from = newAddress();
      const ana = await person('ana');
      await endSessions(ana);
      await spendPlaces(from);
      await ask(ana.session, { from }).expect(429);
      expect(await queriesDuring(() => statuses(20, ana.session, { from }))).toBe(0);
    });

    it('cannot be made of one revoked key that was used here: replayed past the places, it reaches no query', async () => {
      const from = newAddress();
      const ana = await person('ana');
      const key = await keyOf(ana);
      await ask(key, { from }).expect(200);
      await db.query('UPDATE api_keys SET revoked_at = now() WHERE user_id = $1', [ana.id]);
      await spendPlaces(from);
      await ask(key, { from }).expect(429);
      expect(await queriesDuring(() => statuses(20, key, { from }))).toBe(0);
    });

    it('counts an IPv6 subscriber’s whole /64 as one address', async () => {
      const guess = (subnet: string, i: number) => ask(`junk-${i}`, { from: inSubnet(subnet, i) });
      const refused = await inBursts(REFUSED_TOKENS_PER_MINUTE, (i) => guess('a', i));
      expect(new Set(refused.map((res) => res.status))).toEqual(new Set([401]));
      await guess('a', REFUSED_TOKENS_PER_MINUTE).expect(429);
      await guess('b', 0).expect(401);
    });

    it('is not made by expired sessions, but is by expired agent tokens', async () => {
      const ana = await person('ana');
      const lapsed = await expiredSession(sidOf(ana.session), ana.id);
      const from = newAddress();
      const asked = await inBursts(REFUSED_TOKENS_PER_MINUTE + 5, () => ask(lapsed, { from }));
      expect(new Set(asked.map((res) => (res.body as { code: string }).code))).toEqual(
        new Set(['token_expired']),
      );
      await ask('junk', { from }).expect(401);

      const { access } = await connectAgent(ana, { expired: true });
      const elsewhere = newAddress();
      const answers = await inBursts(REFUSED_TOKENS_PER_MINUTE, () => tools(access, elsewhere));
      expect(new Set(answers.map((res) => res.status))).toEqual(new Set([401]));
      await tools(access, elsewhere).expect(429);
    });
  });

  describe('a token remembered as accepted', () => {
    it('is still refused the moment it is revoked, ended or disconnected', async () => {
      const ana = await person('ana');
      const [key, agent] = [await keyOf(ana), await connectAgent(ana)];
      await ask(key).expect(200);
      await tools(agent.access).expect(200);
      await ask(ana.session).expect(200);

      await db.query('UPDATE api_keys SET revoked_at = now() WHERE user_id = $1', [ana.id]);
      await db.query('DELETE FROM agent_grants WHERE user_id = $1', [ana.id]);
      await endSessions(ana);
      await ask(key).expect(401);
      await tools(agent.access).expect(401);
      await ask(ana.session).expect(401);
    });

    it('is refused without a query while its caller is over a limit', async () => {
      const ana = await person('ana');
      const key = await keyOf(ana);
      await statuses(LIMIT + 1, key);
      await statuses(LIMIT + 1, ana.session);
      expect(await queriesDuring(() => statuses(20, key))).toBe(0);
      expect(await queriesDuring(() => statuses(20, ana.session))).toBe(0);
    });
  });

  it('gets back in once its wait is over', async () => {
    const ana = await person('ana');
    expect(await statuses(LIMIT + 2, ana.session)).toEqual([...times(LIMIT, 200), 429, 429]);

    const soon = Date.now() + 61_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => soon);
    try {
      await ask(ana.session).expect(200);
    } finally {
      clock.mockRestore();
    }
  });

  describe('the token endpoint', () => {
    it('counts each connected agent alone, and a refusal for asking too often spends no refresh token', async () => {
      const from = newAddress();
      const ana = await person('ana');
      const [busy, quiet] = [await connectAgent(ana), await connectAgent(ana)];
      let token = busy.refresh;
      // The first, from an agent not seen since the service started, is counted by address until it is answered.
      for (let i = 0; i <= TOKENS_PER_AGENT_PER_MINUTE; i++) {
        const res = await refreshAs(busy.client, token, newAddress()).expect(200);
        token = (res.body as { refresh_token: string }).refresh_token;
      }
      expect((await refreshAs(busy.client, token, from).expect(429)).body.detail).toMatch(WAIT);
      const { rows } = await db.query('SELECT used_at FROM agent_tokens WHERE token_hash = $1', [
        hashOf(token),
      ]);
      expect(rows).toEqual([{ used_at: null }]);
      await refreshAs(quiet.client, quiet.refresh, from).expect(200);
    });

    it('counts refusals by address, leaving the agents it knows there', async () => {
      const from = newAddress();
      const { client, refresh } = await connectAgent(await person('ana'));
      const first = await refreshAs(client, refresh, from).expect(200);
      const guesses = await inBursts(REFUSED_TOKEN_REQUESTS_PER_MINUTE, (i) =>
        refreshAs(client, `srt_guess_${i}`, from),
      );
      expect(new Set(guesses.map((res) => res.status))).toEqual(new Set([400]));
      await refreshAs(client, 'srt_guess', from).expect(429);
      await refreshAs(client, (first.body as { refresh_token: string }).refresh_token, from).expect(200);
    });

    it('counts refusals from an IPv6 subscriber’s whole /64 together', async () => {
      const { client } = await connectAgent(await person('ana'));
      const guess = (subnet: string, i: number) => refreshAs(client, `srt_guess_${i}`, inSubnet(subnet, i));
      const refused = await inBursts(REFUSED_TOKEN_REQUESTS_PER_MINUTE, (i) => guess('c', i));
      expect(new Set(refused.map((res) => res.status))).toEqual(new Set([400]));
      await guess('c', REFUSED_TOKEN_REQUESTS_PER_MINUTE).expect(429);
      await guess('d', 0).expect(400);
    });
  });
});

/** An access token of `userId`'s session `sid` that ran out a minute ago, signed as Sarati signs them. */
function expiredSession(sid: string, userId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ method: 'password', sid })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(LOCAL_ISSUER)
    .setSubject(userId)
    .setIssuedAt(now - 660)
    .setExpirationTime(now - 60)
    .sign(new TextEncoder().encode(SECRET_KEY));
}

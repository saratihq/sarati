import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { jwtVerify } from 'jose';
import request from 'supertest';

import { AppModule } from '../app.module';
import { LogOutputModule } from '../common/log-output';
import { bearerToken } from '../common/bearer';
import { trustProxies } from '../common/trust-proxies';
import type { EnvConfig } from '../config/env.config';
import { mintLocalSession } from '../testing/local-session';
import { SDK_HOME } from './sdk-home';

/**
 * The self-host capability contract, exercised over real HTTP against a real
 * boot — including a real workflow-service stub, because the Anthropic key now
 * comes from that service's store rather than this process's environment.
 *
 * Three regressions it guards, all of which made the composer unreachable on a
 * self-host: a crash-loop without a key, a guard that refused every
 * local-session caller, and a key that only took effect after a restart.
 */

/** Stands in for the value entrypoint.sh generates onto the shared data volume. */
const SECRET = 'shared-secret-off-the-data-volume';

/** What the workflow-service stub currently has stored; mutated mid-test, never re-booted. */
let storedKey: string | null = null;
let serviceStub: Server;
let serviceUrl: string;
/** Every internal token the stub saw, so it can be asserted rather than assumed. */
let internalAuth: string[] = [];
/** The X-Forwarded-For each key read carried — the address workflow-service counts its limits against. */
let forwardedFor: string[] = [];
/** Whether the stub answers key reads as workflow-service does once a caller's limit is spent. */
let rateLimited = false;
let accountAskedFor: string[] = [];
let accountRateLimited = false;
/** Bearers the stub refuses as workflow-service refuses an ended session: well signed, no longer live. */
let refused = new Set<string>();

function refuseSession(res: ServerResponse): void {
  res.writeHead(401, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ detail: 'Invalid token', code: 'token_rejected' }));
}

/** A signed-in caller — the composer answers about THEM, so every probe carries one. */
let callerToken = '';

function asCaller(req: request.Test): request.Test {
  return req.set('Authorization', `Bearer ${callerToken}`);
}

beforeAll(async () => {
  serviceStub = createServer((req, res) => {
    void (async () => {
      const bearer = bearerToken(req.headers.authorization);
      if (req.url === '/api/auth/me') {
        accountAskedFor.push((req.headers['x-forwarded-for'] as string | undefined) ?? '');
        if (accountRateLimited) res.writeHead(429).end('{}');
        else if (bearer === null) res.writeHead(401).end('{}');
        else if (refused.has(bearer)) refuseSession(res);
        else res.writeHead(200).end('{}');
        return;
      }
      if (req.url !== '/api/internal/platform-keys/anthropic') {
        res.writeHead(404).end();
        return;
      }
      // Both credentials, exactly as workflow-service requires: the CALLER's own bearer
      // decides whose key comes back, the internal token proves this is the agent process.
      const internal = (req.headers['x-internal-token'] as string | undefined) ?? '';
      internalAuth.push(internal);
      forwardedFor.push((req.headers['x-forwarded-for'] as string | undefined) ?? '');
      if (rateLimited) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Too many requests. Try again in 24 seconds.' }));
        return;
      }
      if (bearer === null) {
        res.writeHead(401).end();
        return;
      }
      if (refused.has(bearer)) {
        refuseSession(res);
        return;
      }
      try {
        // As workflow-service verifies it: minted for this purpose, and for the caller it rides beside.
        const { payload } = await jwtVerify(internal, new TextEncoder().encode(SECRET), {
          issuer: 'orchestr:internal',
          audience: 'platform-keys:anthropic',
          algorithms: ['HS256'],
        });
        if (payload.sub !== createHash('sha256').update(bearer).digest('base64url'))
          throw new Error('unbound');
      } catch {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ api_key: storedKey }));
    })();
  });
  await new Promise<void>((resolve) => serviceStub.listen(0, '127.0.0.1', resolve));
  serviceUrl = `http://127.0.0.1:${(serviceStub.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => serviceStub.close(resolve));
});

const BASE_ENV = {
  ENVIRONMENT: 'development',
  PORT: '8010',
};

const localToken = (
  over: {
    secret?: string;
    sub?: string;
    issuer?: string;
    lifetime?: number;
    claims?: Record<string, unknown>;
  } = {},
): Promise<string> => mintLocalSession(over.secret ?? SECRET, over.sub ?? 'user_selfhost_1', over);

const sdkHome = mkdtempSync(join(tmpdir(), 'sarati-composer-'));
afterAll(() => rmSync(sdkHome, { recursive: true, force: true }));

async function boot(overrides: Record<string, string>): Promise<INestApplication> {
  process.env = { PATH: process.env.PATH, ...BASE_ENV, WORKFLOW_SERVICE_URL: serviceUrl, ...overrides };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(SDK_HOME)
    .useValue(sdkHome)
    .compile();
  const app = moduleRef.createNestApplication();
  trustProxies(
    app,
    app.get(ConfigService<{ env: EnvConfig }, true>).get('env', { infer: true }).trustProxyHops,
  );
  // An exclusive loopback port: supertest's own listen(0) on the IPv6 wildcard can collide with a 127.0.0.1 socket.
  await app.listen(0, '127.0.0.1');
  return app;
}

describe('composer availability', () => {
  const realEnv = process.env;
  let app: INestApplication | null = null;

  beforeEach(async () => {
    storedKey = null;
    internalAuth = [];
    forwardedFor = [];
    rateLimited = false;
    accountAskedFor = [];
    accountRateLimited = false;
    refused = new Set();
    callerToken = await localToken();
  });

  afterEach(async () => {
    await app?.close();
    app = null;
    process.env = realEnv;
  });

  it('imports the module that writes the log out before any other, so Nest stops it last', () => {
    expect((Reflect.getMetadata(MODULE_METADATA.IMPORTS, AppModule) as unknown[])[0]).toBe(LogOutputModule);
  });

  describe('no credentials at all', () => {
    it('boots instead of throwing, and names the shared secret first', async () => {
      app = await boot({});

      const res = await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200);

      // Auth comes FIRST now: the Anthropic key is set in Settings, and nobody can sign in
      // to reach Settings — or read the store — until SECRET_KEY is shared.
      expect(res.body).toEqual({
        status: 'disabled',
        reason: 'caller_auth_unconfigured',
        message: expect.stringContaining('SECRET_KEY'),
        docs: expect.any(String),
      });
    });

    it('503s the functional endpoints with the reason, ahead of auth', async () => {
      app = await boot({});

      // No Authorization header: the 401 would be the misleading answer here.
      const res = await asCaller(request(app.getHttpServer()).post('/api/composer/stream'))
        .send({ message: 'build me a workflow' })
        .expect(503);

      expect(res.body).toMatchObject({ reason: 'caller_auth_unconfigured' });
    });

    it('503s a malformed body too — the gate is not behind validation', async () => {
      app = await boot({});

      await asCaller(request(app.getHttpServer()).post('/api/composer/stream')).send({}).expect(503);
    });

    it('keeps /api/health answering — the container HEALTHCHECK depends on it', async () => {
      app = await boot({});

      await request(app.getHttpServer()).get('/api/health').expect(200, { status: 'ok' });
    });
  });

  describe('a stored key but no caller auth', () => {
    it('stays disabled rather than serving an unauthenticated composer', async () => {
      storedKey = 'sk-test';
      app = await boot({});

      const res = await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200);

      expect(res.body).toMatchObject({
        status: 'disabled',
        reason: 'caller_auth_unconfigured',
        message: expect.stringContaining('SECRET_KEY'),
      });
      await asCaller(request(app.getHttpServer()).post('/api/composer/stream'))
        .send({ message: 'hi' })
        .expect(503);
    });

    it('a retired CLERK_ISSUER without the shared secret is still disabled — the store is unreadable', async () => {
      storedKey = 'sk-test';
      app = await boot({ CLERK_ISSUER: 'https://clerk.example' });

      const res = await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200);

      expect(res.body).toMatchObject({ status: 'disabled', reason: 'caller_auth_unconfigured' });
    });
  });

  describe('caller auth configured, no key stored', () => {
    it('is the OTHER reason, and points at Settings rather than at an env var', async () => {
      app = await boot({ SECRET_KEY: SECRET });

      const res = await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200);

      expect(res.body).toMatchObject({
        status: 'disabled',
        reason: 'anthropic_api_key_missing',
        message: expect.stringContaining('Settings'),
      });
    });

    it('still deletes a chat, which needs no key, for a signed-in caller only', async () => {
      app = await boot({ SECRET_KEY: SECRET });
      const post = (path: string): request.Test =>
        request(app!.getHttpServer()).post(`/api/composer/${path}`);

      await asCaller(post('clear')).send({ scratch: true, draft_id: randomUUID() }).expect(201);
      await post('clear').send({ scratch: true }).expect(401);
      const asked = await asCaller(post('stream')).send({ message: 'hi' }).expect(503);
      expect(asked.body).toMatchObject({ reason: 'anthropic_api_key_missing' });
    });
  });

  describe('fully configured', () => {
    const CONFIGURED = { SECRET_KEY: SECRET };

    it('reports ok, unauthenticated and without leaking config', async () => {
      storedKey = 'sk-test';
      app = await boot(CONFIGURED);

      const res = await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200);

      // Exactly this shape: the probe is public, so the model and the key must not ride along.
      expect(res.body).toEqual({ status: 'ok' });
    });

    it('hands the functional endpoints back to auth — 401, not 503', async () => {
      storedKey = 'sk-test';
      refused.add(callerToken);
      app = await boot(CONFIGURED);

      await asCaller(request(app.getHttpServer()).post('/api/composer/stream'))
        .send({ message: 'hi' })
        .expect(401);
    });

    it('proves the PROCESS with a signed token, never the raw secret on the wire', async () => {
      storedKey = 'sk-test';
      app = await boot(CONFIGURED);

      await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200, { status: 'ok' });

      expect(internalAuth.length).toBeGreaterThan(0);
      for (const token of internalAuth) {
        expect(token).not.toContain(SECRET);
        expect(token.split('.')).toHaveLength(3); // a JWS, not the secret itself
      }
    });

    /** The composer answers about YOU, so a probe with no caller can only be "no key for you". */
    it('reports disabled for a caller-less probe rather than guessing', async () => {
      storedKey = 'sk-test';
      app = await boot(CONFIGURED);

      const res = await request(app.getHttpServer()).get('/api/composer/status').expect(200);
      expect(res.body).toMatchObject({ status: 'disabled', reason: 'anthropic_api_key_missing' });
    });

    /** The whole point of the move: a key set in Settings works without restarting anything. */
    it('flips from disabled to ok when a key is stored, with no restart', async () => {
      app = await boot(CONFIGURED);

      const before = await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200);
      expect(before.body).toMatchObject({ status: 'disabled', reason: 'anthropic_api_key_missing' });

      storedKey = 'sk-set-just-now';

      await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200, { status: 'ok' });
    });

    it('falls back to disabled — never to a stale key — when the service goes away', async () => {
      storedKey = 'sk-test';
      app = await boot({ ...CONFIGURED, WORKFLOW_SERVICE_URL: 'http://127.0.0.1:1' });

      const res = await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200);

      expect(res.body).toMatchObject({ status: 'disabled', reason: 'anthropic_api_key_missing' });
    });
  });

  describe('MOCK_AUTH', () => {
    it('serves with the shared secret and the fallback key', async () => {
      storedKey = 'sk-test';
      app = await boot({
        SECRET_KEY: SECRET,
        MOCK_AUTH: 'true',
        WORKFLOW_SERVICE_API_KEY: 'ork_test',
      });

      await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200, { status: 'ok' });
    });
  });

  describe('local sessions (self-host)', () => {
    // Everything a self-host has: the SECRET_KEY the workflow service already signs its
    // sessions with. The Anthropic key comes from that service's store (`storedKey`).
    const SELF_HOST = { SECRET_KEY: SECRET };

    /**
     * /token is guard-protected and answers 404 for a session it does not know,
     * without reaching Anthropic — so 404 means "the guard let this caller
     * through" and 401 means it did not. That is the whole boundary under test.
     */
    // These probe the AUTH boundary, so the enabled gate ahead of it must be satisfied.
    beforeEach(() => {
      storedKey = 'sk-test';
    });

    function callAs(authorization?: string): request.Test {
      const req = request(app!.getHttpServer()).post('/api/composer/token');
      if (authorization) req.set('Authorization', authorization);
      return req.send({ session_id: randomUUID() });
    }

    function callToken(token?: string): request.Test {
      return callAs(token && `Bearer ${token}`);
    }

    function statusAs(authorization?: string): request.Test {
      const req = request(app!.getHttpServer()).get('/api/composer/status');
      return authorization ? req.set('Authorization', authorization) : req;
    }

    it('the shared SECRET_KEY plus a stored key enables the composer', async () => {
      storedKey = 'sk-test';
      app = await boot(SELF_HOST);

      await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200, { status: 'ok' });
    });

    it("sends each visitor's address on behind Sarati's proxy, so the service counts their limits apart", async () => {
      app = await boot({ ...SELF_HOST, TRUST_PROXY_HOPS: '1' });

      for (const visitor of ['203.0.113.1', '2001:db8:a:b::7']) {
        await asCaller(request(app.getHttpServer()).get('/api/composer/status'))
          .set('X-Forwarded-For', visitor)
          .expect(200, { status: 'ok' });
      }
      expect(forwardedFor).toEqual(['203.0.113.1', '2001:db8:a:b::7']);
    });

    it('asks whether an account is live for its visitor, and passes on that it asked too often', async () => {
      storedKey = 'sk-test';
      app = await boot({ ...SELF_HOST, TRUST_PROXY_HOPS: '1' });
      const server = app.getHttpServer();
      const token = (): request.Test =>
        asCaller(request(server).post('/api/composer/token'))
          .set('X-Forwarded-For', '203.0.113.7')
          .send({ session_id: randomUUID() });

      await token().expect(404);
      accountRateLimited = true;
      const refused = await token().expect(429);
      expect(refused.body).toMatchObject({
        reason: 'rate_limited',
        message: 'Too many requests. Try again in a minute.',
      });
      expect(accountAskedFor).toEqual(['203.0.113.7', '203.0.113.7']);
    });

    it('says a rate-limited caller asked too often — never that they lack a key — and the endpoints answer 429', async () => {
      storedKey = 'sk-test';
      rateLimited = true;
      app = await boot(SELF_HOST);

      const status = await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200);
      expect(status.body).toEqual({
        status: 'disabled',
        reason: 'rate_limited',
        message: 'Too many requests. Try again in a minute.',
        docs: expect.any(String),
      });
      const token = await asCaller(request(app.getHttpServer()).post('/api/composer/token'))
        .send({ session_id: randomUUID() })
        .expect(429);
      expect(token.body).toMatchObject({ reason: 'rate_limited' });
    });

    it('sends on only the entry the trusted proxy added, never one the visitor wrote before it', async () => {
      app = await boot({ ...SELF_HOST, TRUST_PROXY_HOPS: '1' });

      await asCaller(request(app.getHttpServer()).get('/api/composer/status'))
        .set('X-Forwarded-For', '198.51.100.66, 203.0.113.1')
        .expect(200, { status: 'ok' });
      expect(forwardedFor).toEqual(['203.0.113.1']);
    });

    it('trusting no proxy, sends on the connecting address, never one a caller wrote', async () => {
      app = await boot(SELF_HOST);

      await asCaller(request(app.getHttpServer()).get('/api/composer/status'))
        .set('X-Forwarded-For', '198.51.100.66')
        .expect(200, { status: 'ok' });
      expect(forwardedFor).toEqual([expect.stringMatching(/^(::ffff:)?127\.0\.0\.1$/)]);
    });

    it('authenticates a local session token', async () => {
      app = await boot(SELF_HOST);

      await callToken(await localToken()).expect(404);
    });

    it('still refuses an unauthenticated caller', async () => {
      app = await boot(SELF_HOST);

      await callToken().expect(401);
    });

    it('takes the Bearer scheme in any case and after any run of spaces or tabs, as workflow-service does; no Bearer credential is "Not authenticated" and caller-less, one that is not token68 is "Invalid token" and left to that 401', async () => {
      app = await boot(SELF_HOST);
      const token = await localToken();

      for (const authorization of [
        `bearer ${token}`,
        `BEARER ${token}`,
        `Bearer  ${token}`,
        `Bearer\t${token}`,
      ]) {
        const status = await statusAs(authorization);
        const accepted = await callAs(authorization);
        expect([authorization, status.body, accepted.status]).toEqual([authorization, { status: 'ok' }, 404]);
      }

      const absent = { message: 'Not authenticated', status: 'disabled' };
      const malformed = { message: 'Invalid token', status: 'ok' };
      const refusals: [string | undefined, { message: string; status: string }][] = [
        [undefined, absent],
        [`Bearerx ${token}`, absent],
        ['Bearer', absent],
        [`Basic ${Buffer.from(`user_selfhost_1:${token}`).toString('base64')}`, absent],
        [`Bearer ${token} extra`, malformed],
        [`bearer ${token}%20extra`, malformed],
      ];
      for (const [authorization, answer] of refusals) {
        const status = await statusAs(authorization);
        const refused = await callAs(authorization);
        expect([authorization, refused.status, refused.body.message, status.body.status]).toEqual([
          authorization,
          401,
          answer.message,
          answer.status,
        ]);
      }
    });

    it('rejects a token signed with a different secret', async () => {
      app = await boot(SELF_HOST);

      const res = await callToken(await localToken({ secret: 'not-the-shared-secret' })).expect(401);
      expect(res.body).toMatchObject({ message: 'Invalid token' });
    });

    it('rejects a foreign issuer even when it is signed with the right secret', async () => {
      app = await boot(SELF_HOST);

      // Holding SECRET_KEY is not enough: a token has to be a workflow-service session.
      await callToken(await localToken({ issuer: 'orchestr:internal' })).expect(401);
    });

    it('rejects a subject-less token rather than admitting an unkeyed caller', async () => {
      app = await boot(SELF_HOST);

      // `sub` is the durable composer-thread key, so a blank one cannot be let in.
      await callToken(await localToken({ sub: '' })).expect(401);
    });

    it('says "expired" for a lapsed session, so the client re-logins instead of hunting a bug', async () => {
      app = await boot(SELF_HOST);

      const res = await callToken(await localToken({ lifetime: -60 })).expect(401);
      expect(res.body).toMatchObject({ message: 'Token expired' });
    });

    it('reports caller auth unconfigured when SECRET_KEY is absent, naming the fix', async () => {
      storedKey = 'sk-test';
      app = await boot({});

      const res = await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200);

      expect(res.body.reason).toBe('caller_auth_unconfigured');
      expect(res.body.message).toContain('SECRET_KEY');
      expect(res.body.message).not.toContain('CLERK');
    });

    it('refuses a well-signed session the service no longer takes on every route, as unauthenticated, never as "no key"', async () => {
      const ended = await localToken({ sub: 'user_signed_out' });
      refused.add(ended);
      app = await boot(SELF_HOST);

      expect((await callToken(ended).expect(401)).body).toMatchObject({ message: 'Invalid token' });
      await request(app.getHttpServer())
        .post('/api/composer/stream')
        .set('Authorization', `Bearer ${ended}`)
        .send({ message: 'hi' })
        .expect(401);
      await callToken(await localToken()).expect(404);
    });

    it('leaves which sign-in is on to the service — a session it takes passes whatever LOCAL_AUTH_ENABLED or OIDC_* say here', async () => {
      app = await boot({
        ...SELF_HOST,
        LOCAL_AUTH_ENABLED: 'false',
        OIDC_ISSUER: 'https://login.example.com/',
        OIDC_CLIENT_ID: 'sarati',
      });

      await asCaller(request(app.getHttpServer()).get('/api/composer/status')).expect(200, { status: 'ok' });
      await callToken(
        await localToken({ claims: { method: 'oidc', idp: 'https://other.example.com/' } }),
      ).expect(404);
    });
  });
});

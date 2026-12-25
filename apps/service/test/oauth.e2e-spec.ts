import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { EncryptionService } from '../src/common/crypto/encryption.service';
import { ConnectionsService } from '../src/connections/connections.service';
import { ConnectionEntity } from '../src/database/entities/connection.entity';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
// The access token the fake provider mints; the fake resource server demands it.
const ACCESS_TOKEN = 'oauth-access-token-abc';
// Minted by the refresh_token grant (the rotation test).
const REFRESHED_TOKEN = 'oauth-access-token-refreshed';
const REFRESH_TOKEN = 'oauth-refresh-token-1';
const REDIRECT_URI = 'http://localhost:3100/integrations/callback';

/** OAuth2 authorization-code flow for managed connections, end to end against a throwaway provider. */
describe('oauth connection flow (e2e, isolated DB, mock auth)', () => {
  let app: INestApplication;
  let providerServer: Server;
  let providerUrl: string;
  let lastTokenBody = '';
  let refreshGrants = 0;
  /** Every request the fake provider receives — proves a blocked flow never fetches. */
  let providerHits = 0;
  /** What the fake provider answers to refresh grants (the health tests break it). */
  let refreshReply: 'ok' | 'invalid_grant' | '503' | '429' | 'redirect' | 'truncate' = 'ok';
  /** Set, the fake provider takes each refresh token once, a new one with every answer, which it gives after as long as the outcome has here. */
  let rotation: { live: string; redeemed: string[]; grantedAfterMs: number; refusedAfterMs: number } | null =
    null;
  const savedOauthEnv = new Map<string, string | undefined>();

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);

    // The registry must contain EXACTLY the fake "acme" provider, so blank every inherited
    // OAUTH_* var (environment or .env) before app init and restore it in afterAll.
    let envFile = '';
    try {
      envFile = readFileSync('.env', 'utf8');
    } catch {
      // no .env — nothing declared there
    }
    const inheritedKeys = new Set<string>([
      ...[...envFile.matchAll(/^\s*(OAUTH_[A-Z0-9_]+)\s*=/gm)].map((m) => m[1] as string),
      ...Object.keys(process.env).filter((k) => k.startsWith('OAUTH_')),
    ]);
    for (const key of inheritedKeys) {
      if (key.startsWith('OAUTH_ACME_') || key === 'OAUTH_REDIRECT_URI') continue;
      savedOauthEnv.set(key, process.env[key]);
      process.env[key] = '';
    }

    // Fake provider: /token mints (and refreshes) the access token.
    providerServer = createServer((req, res) => {
      providerHits += 1;
      if (req.url === '/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          lastTokenBody = Buffer.concat(chunks).toString('utf8');
          const grant = new URLSearchParams(lastTokenBody);
          if (grant.get('grant_type') === 'refresh_token') {
            refreshGrants += 1;
            if (rotation && refreshReply === 'ok') {
              const sent = grant.get('refresh_token')!;
              rotation.redeemed.push(sent);
              const granted = sent === rotation.live;
              const turn = rotation.redeemed.length;
              if (granted) rotation.live = `refresh-${turn}`;
              const answer = granted
                ? { access_token: `access-${turn}`, refresh_token: `refresh-${turn}`, expires_in: 3600 }
                : { error: 'invalid_grant' };
              setTimeout(
                () => {
                  res.writeHead(granted ? 200 : 400, { 'content-type': 'application/json' });
                  res.end(JSON.stringify(answer));
                },
                granted ? rotation.grantedAfterMs : rotation.refusedAfterMs,
              );
              return;
            }
            if (refreshReply === '503' || refreshReply === '429') {
              res.writeHead(Number(refreshReply), { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'temporarily_unavailable' }));
              return;
            }
            if (refreshReply === 'redirect') {
              res.writeHead(308, { location: '/token2' });
              res.end();
              return;
            }
            if (refreshReply === 'truncate') {
              res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
              res.write('{"access_', () => setTimeout(() => res.socket?.destroy(), 50));
              return;
            }
            if (refreshReply === 'invalid_grant') {
              // The provider revoked the refresh token — the standard reply.
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Token revoked' }));
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: REFRESHED_TOKEN,
                token_type: 'Bearer',
                expires_in: 3600,
              }),
            );
            return;
          }
          if (grant.get('code') === 'auth-code-truncate') {
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
            res.write('{"access_', () => setTimeout(() => res.socket?.destroy(), 50));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          // `auth-code-expiring` mints a near-expired token with a refresh token; `auth-code-expired` an expired one.
          const expiring = grant.get('code') === 'auth-code-expiring';
          const expired = grant.get('code') === 'auth-code-expired';
          res.end(
            JSON.stringify({
              access_token: ACCESS_TOKEN,
              token_type: 'Bearer',
              expires_in: expired ? -60 : expiring ? 30 : 3600,
              ...(expiring || expired ? { refresh_token: REFRESH_TOKEN } : {}),
              scope: 'read:data',
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => providerServer.listen(0, '127.0.0.1', resolve));
    providerUrl = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}`;

    // Set before app init so the OAuthProviders factory picks "acme" up.
    process.env.OAUTH_ACME_CLIENT_ID = 'acme-client';
    process.env.OAUTH_ACME_CLIENT_SECRET = 'acme-secret';
    process.env.OAUTH_ACME_AUTH_URL = `${providerUrl}/authorize`;
    process.env.OAUTH_ACME_TOKEN_URL = `${providerUrl}/token`;
    process.env.OAUTH_ACME_SCOPES = 'read:data';
    process.env.OAUTH_REDIRECT_URI = REDIRECT_URI;

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'true';
    process.env.FERNET_KEY = TEST_FERNET_KEY;

    // The APP_GUARD ThrottlerGuard can't be overridden by token, so stub its storage to never block.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 0, timeToExpire: 0, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await new Promise<void>((resolve, reject) => providerServer.close((e) => (e ? reject(e) : resolve())));
    for (const k of [
      'OAUTH_ACME_CLIENT_ID',
      'OAUTH_ACME_CLIENT_SECRET',
      'OAUTH_ACME_AUTH_URL',
      'OAUTH_ACME_TOKEN_URL',
      'OAUTH_ACME_SCOPES',
      'OAUTH_REDIRECT_URI',
    ]) {
      delete process.env[k];
    }
    for (const [k, v] of savedOauthEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  it('lists the configured provider (no secrets)', async () => {
    const res = await request(app.getHttpServer()).get('/api/connections/oauth/providers').expect(200);
    expect(res.body).toEqual([{ provider: 'acme', scopes: ['read:data'] }]);
    expect(JSON.stringify(res.body)).not.toContain('acme-secret');
  });

  it('authorize builds a consent URL with the right params + PKCE', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({ provider: 'acme' })
      .expect(201);
    expect(typeof res.body.state).toBe('string');

    const url = new URL(res.body.authorize_url);
    expect(url.origin + url.pathname).toBe(`${providerUrl}/authorize`);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('acme-client');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(url.searchParams.get('scope')).toBe('read:data');
    expect(url.searchParams.get('state')).toBe(res.body.state);
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('rejects authorize for an unconfigured provider', async () => {
    await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({ provider: 'google' })
      .expect(400);
  });

  /** The mock-auth user id that owns connections created via the API. */
  async function currentUserId(): Promise<string> {
    const me = await request(app.getHttpServer()).get('/api/auth/me').expect(200);
    return me.body.user.id as string;
  }

  it('callback exchanges the code, stores an oauth2 connection, and it resolves to a real Bearer token', async () => {
    // The browser step is simulated — authorize, then straight to callback.
    const auth = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({ provider: 'acme' })
      .expect(201);
    const state = auth.body.state as string;

    const cb = await request(app.getHttpServer())
      .post('/api/connections/oauth/callback')
      .send({ code: 'auth-code-1', state })
      .expect(201);
    expect(cb.body.status).toBe('connected');
    expect(cb.body.connection.auth_type).toBe('oauth2');
    expect(cb.body.connection.provider).toBe('acme');
    expect(JSON.stringify(cb.body)).not.toContain(ACCESS_TOKEN); // token never returned
    const connectionId = cb.body.connection.id as string;

    // The token endpoint received a proper PKCE authorization_code grant.
    const grant = new URLSearchParams(lastTokenBody);
    expect(grant.get('grant_type')).toBe('authorization_code');
    expect(grant.get('code')).toBe('auth-code-1');
    expect(grant.get('code_verifier')).toBeTruthy();

    // The secret is only ever materialized at resolution — never returned over the API or held in the plan.
    const cred = (await app.get(ConnectionsService).getCredential(await currentUserId(), connectionId)) as {
      access_token?: string;
    };
    expect(cred.access_token).toBe(ACCESS_TOKEN);
  });

  it('refreshes a near-expired oauth2 token at run time, persists it, and refreshes ONCE', async () => {
    // A token expiring in 30s is inside the 60s skew, so the first resolution must refresh.
    const auth = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({ provider: 'acme' })
      .expect(201);
    const cb = await request(app.getHttpServer())
      .post('/api/connections/oauth/callback')
      .send({ code: 'auth-code-expiring', state: auth.body.state })
      .expect(201);
    const connectionId = cb.body.connection.id as string;
    const connections = app.get(ConnectionsService);
    const userId = await currentUserId();

    // First resolution (what a run does): the near-expired token is refreshed.
    expect(refreshGrants).toBe(0);
    const first = (await connections.getCredential(userId, connectionId)) as { access_token?: string };
    expect(first.access_token).toBe(REFRESHED_TOKEN);
    expect(refreshGrants).toBe(1);

    // The refresh grant carried the stored refresh token + client creds.
    const grant = new URLSearchParams(lastTokenBody);
    expect(grant.get('grant_type')).toBe('refresh_token');
    expect(grant.get('refresh_token')).toBe(REFRESH_TOKEN);

    // Second resolution uses the PERSISTED rotated token — no second refresh.
    const second = (await connections.getCredential(userId, connectionId)) as { access_token?: string };
    expect(second.access_token).toBe(REFRESHED_TOKEN);
    expect(refreshGrants).toBe(1);
  });

  // ─── Connection health (H4): the test probe + run-time status transitions ───

  /** Mint an acme oauth2 connection via the full authorize → callback flow. */
  async function mintConnection(code: string): Promise<string> {
    const auth = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({ provider: 'acme' })
      .expect(201);
    const cb = await request(app.getHttpServer())
      .post('/api/connections/oauth/callback')
      .send({ code, state: auth.body.state })
      .expect(201);
    return cb.body.connection.id as string;
  }

  async function listedRow(id: string): Promise<Record<string, unknown>> {
    const list = await request(app.getHttpServer()).get('/api/connections').expect(200);
    return list.body.find((c: { id: string }) => c.id === id);
  }

  it('test probe forces a refresh grant when one exists and reports renewed access', async () => {
    const id = await mintConnection('auth-code-expiring');
    const before = refreshGrants;
    const res = await request(app.getHttpServer()).post(`/api/connections/${id}/test`).expect(200);
    expect(res.body).toMatchObject({ ok: true, status: 'active' });
    expect(res.body.detail).toContain('renewed');
    expect(refreshGrants).toBe(before + 1); // the probe actually redeemed the grant

    const row = await listedRow(id);
    expect(row).toMatchObject({ status: 'active', status_reason: null });
    expect(typeof row.last_checked_at).toBe('string');
  });

  it('a declined refresh flips the row to expired with a plain-language reason — and a later probe heals it', async () => {
    const id = await mintConnection('auth-code-expiring');
    refreshReply = 'invalid_grant';
    const res = await request(app.getHttpServer()).post(`/api/connections/${id}/test`).expect(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.status).toBe('expired');
    // Product copy, never the raw provider error (that goes to the log).
    expect(res.body.detail).toBe('The provider declined to renew access — reconnect this account.');
    expect(JSON.stringify(res.body)).not.toContain('invalid_grant');
    expect(await listedRow(id)).toMatchObject({
      status: 'expired',
      status_reason: 'The provider declined to renew access — reconnect this account.',
    });

    // Recovery: the provider accepts refreshes again → the same probe heals the row.
    refreshReply = 'ok';
    const again = await request(app.getHttpServer()).post(`/api/connections/${id}/test`).expect(200);
    expect(again.body).toMatchObject({ ok: true, status: 'active' });
    expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
  });

  it.each([
    ['503', 'The provider could not be reached — try again shortly.'],
    ['429', 'The provider could not be reached — try again shortly.'],
  ] as const)(
    'a probe whose refresh meets a %s keeps the connection active, since nothing was refused',
    async (reply, detail) => {
      const id = await mintConnection('auth-code-expiring');
      refreshReply = reply;
      try {
        const res = await request(app.getHttpServer()).post(`/api/connections/${id}/test`).expect(200);
        expect(res.body).toMatchObject({ ok: false, status: 'active', detail });
      } finally {
        refreshReply = 'ok';
      }
      expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
    },
  );

  it('a probe whose token endpoint redirects says where to, and keeps the connection active', async () => {
    const id = await mintConnection('auth-code-expiring');
    refreshReply = 'redirect';
    try {
      const res = await request(app.getHttpServer()).post(`/api/connections/${id}/test`).expect(200);
      expect(res.body).toMatchObject({ ok: false, status: 'active' });
      expect(res.body.detail).toBe(
        `the token endpoint ${providerUrl} redirected (308) to ${providerUrl}/token2; use that URL as the token URL, since a token endpoint must answer directly`,
      );
    } finally {
      refreshReply = 'ok';
    }
    expect(await listedRow(id)).toMatchObject({ status: 'active' });
  });

  it.each(['truncate', '503'] as const)(
    'a RUN-TIME refresh that meets a %s fails the step but does not call the connection declined',
    async (reply) => {
      const id = await mintConnection('auth-code-expired');
      refreshReply = reply;
      const me = await request(app.getHttpServer()).get('/api/auth/me').expect(200);
      try {
        await expect(app.get(ConnectionsService).getCredential(me.body.user.id, id)).rejects.toThrow(
          /token refresh failed/,
        );
      } finally {
        refreshReply = 'ok';
      }
      expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
    },
  );

  it('a callback whose token response breaks off answers 502 with the reason, not an opaque 500', async () => {
    const auth = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({ provider: 'acme' })
      .expect(201);
    const res = await request(app.getHttpServer())
      .post('/api/connections/oauth/callback')
      .send({ code: 'auth-code-truncate', state: auth.body.state })
      .expect(502);
    expect(res.body.detail).toMatch(
      new RegExp(
        `^The token exchange failed: the connection to ${providerUrl.replace(/\./g, '\\.')} broke while reading the token response`,
      ),
    );
  });

  it('a failed RUN-TIME refresh of an expired token persists the expired status (H4 failure path)', async () => {
    const id = await mintConnection('auth-code-expired'); // hard-expired at mint
    refreshReply = 'invalid_grant';
    const me = await request(app.getHttpServer()).get('/api/auth/me').expect(200);
    // Credential resolution (what every run does) both throws AND records why.
    await expect(app.get(ConnectionsService).getCredential(me.body.user.id, id)).rejects.toThrow(
      "This Acme account isn't active — its owner tests it under Integrations once it works again, or reconnects it there",
    );
    refreshReply = 'ok';
    expect(await listedRow(id)).toMatchObject({
      status: 'expired',
      status_reason: 'The provider declined to renew access — reconnect this account.',
    });
  });

  describe('the run that finds a sign-in ended', () => {
    const rows = () => app.get(DataSource).getRepository(ConnectionEntity);
    const profileAs = async (connectionId: string): Promise<string> => {
      const plan = {
        id: 'ended',
        nodes: [
          {
            kind: 'action',
            id: 's0',
            actionId: 'asana.get_task',
            props: { task_gid: '1' },
            auth: { connectionId },
          },
        ],
      };
      const run = await request(app.getHttpServer()).post('/api/runs').send({ plan });
      return run.body.detail as string;
    };
    const rewrite = async (id: string, change: (credential: Record<string, unknown>) => void) => {
      const encryption = app.get(EncryptionService);
      const row = await rows().findOneByOrFail({ id });
      const credential = JSON.parse(encryption.decryptToken(row.credential)) as Record<string, unknown>;
      change(credential);
      await rows().update({ id }, { credential: encryption.encryptToken(JSON.stringify(credential)) });
    };

    let warned: jest.SpyInstance;
    beforeEach(() => {
      warned = jest.spyOn(Logger.prototype, 'warn');
    });
    afterEach(() => {
      warned.mockRestore();
      refreshReply = 'ok';
    });

    it.each([
      {
        how: 'the provider declines to renew it',
        end: () => void (refreshReply = 'invalid_grant'),
        logged: /token refresh failed: .*invalid_grant/,
      },
      {
        how: 'it ran out with nothing to renew it by',
        end: (id: string) => rewrite(id, (credential) => delete credential.refresh_token),
        logged: /access token expired and no refresh_token was granted/,
      },
      {
        how: "it ran out and its app isn't set up any more",
        end: (id: string) => rows().update({ id }, { oauthClient: null }),
        logged: /access token expired and provider "asana" is not configured/,
      },
    ])('says what every later run says, and leaves the cause to the log: $how', async ({ end, logged }) => {
      const id = await mintByoConnection('auth-code-expired', 'asana');
      await end(id);
      const first = await profileAs(id);
      expect(first).toBe(
        'Step "s0" runs as an Asana account that isn\'t active — pick another of your Asana accounts on the step',
      );
      expect(await profileAs(id)).toBe(first);
      expect(await listedRow(id)).toMatchObject({ status: 'expired' });
      const lines = warned.mock.calls.map(([line]) => String(line)).filter((line) => logged.test(line));
      expect(lines).toEqual([expect.stringContaining(id)]);
    });

    it('still names an outage, after which the connection works on', async () => {
      const id = await mintByoConnection('auth-code-expired', 'asana');
      refreshReply = '503';
      expect(await profileAs(id)).toContain('token refresh failed');
      expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
    });
  });

  it('says of a sign-in that cannot be renewed that it was not checked, and until when it is good at most', async () => {
    const id = await mintConnection('auth-code-1'); // 1h token, NO refresh token
    const before = refreshGrants;
    const res = await request(app.getHttpServer()).post(`/api/connections/${id}/test`).expect(200);
    expect(res.body).toEqual({
      unchecked: true,
      ok: false,
      status: 'active',
      detail: expect.stringMatching(
        /^We can't check this sign-in, because the app gave no way to renew it\. It is good until \d{4}-\d\d-\d\d \d\d:\d\d UTC at most\. The next run will show whether it works\.$/,
      ),
    });
    expect(refreshGrants).toBe(before); // nothing was redeemed
    expect(await listedRow(id)).toMatchObject({
      last_checked_at: null,
      checkable: true,
      never_checked: false,
    });
  });

  it('rejects a callback with an unknown state, and a replayed (single-use) state', async () => {
    await request(app.getHttpServer())
      .post('/api/connections/oauth/callback')
      .send({ code: 'c', state: 'never-issued' })
      .expect(400);

    const auth = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({ provider: 'acme' })
      .expect(201);
    const state = auth.body.state as string;
    await request(app.getHttpServer())
      .post('/api/connections/oauth/callback')
      .send({ code: 'c', state })
      .expect(201);
    // Same state again → consumed → 400.
    await request(app.getHttpServer())
      .post('/api/connections/oauth/callback')
      .send({ code: 'c', state })
      .expect(400);
  });

  // ─── BYO OAuth own-client (A2) — `byoapp` is NOT env-configured ───

  const BYO_CLIENT = {
    client_id: 'byo-client',
    client_secret: 'byo-secret',
    scopes: ['read:data'],
  };

  it('authorize with a BYO own-client works for an UNconfigured provider', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({
        provider: 'byoapp',
        oauth_client: {
          ...BYO_CLIENT,
          auth_url: `${providerUrl}/authorize`,
          token_url: `${providerUrl}/token`,
        },
      })
      .expect(201);

    const url = new URL(res.body.authorize_url);
    expect(url.origin + url.pathname).toBe(`${providerUrl}/authorize`);
    expect(url.searchParams.get('client_id')).toBe('byo-client'); // the user's OWN client
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(url.searchParams.get('code_challenge')).toBeTruthy(); // PKCE on by default
    expect(JSON.stringify(res.body)).not.toContain('byo-secret'); // secret never returned
  });

  it.each([
    { entered: '?audience=api&prompt=consent', keeps: { audience: 'api', prompt: 'consent' } },
    { entered: '?', keeps: {} },
    {
      entered:
        '?audience=api&state=theirs&client_id=theirs&redirect_uri=https%3A%2F%2Felsewhere.test%2F&response_type=token&scope=theirs&code_challenge=theirs&code_challenge_method=plain',
      keeps: { audience: 'api' },
    },
  ])('adds to the query an authorization URL already has: $entered', async ({ entered, keeps }) => {
    const res = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({
        provider: 'byoapp',
        oauth_client: {
          ...BYO_CLIENT,
          auth_url: `${providerUrl}/authorize${entered}`,
          token_url: `${providerUrl}/token`,
        },
      })
      .expect(201);

    const url = new URL(res.body.authorize_url);
    expect(url.origin + url.pathname).toBe(`${providerUrl}/authorize`);
    const { code_challenge: challenge, ...rest } = Object.fromEntries(url.searchParams);
    expect(challenge).toMatch(/^[\w-]{43}$/);
    expect(rest).toEqual({
      ...keeps,
      response_type: 'code',
      client_id: 'byo-client',
      redirect_uri: REDIRECT_URI,
      state: res.body.state,
      scope: 'read:data',
      code_challenge_method: 'S256',
    });
    expect([...url.searchParams]).toHaveLength(Object.keys(rest).length + 1);
  });

  /** Full BYO authorize → callback → connection, returning its id. */
  async function mintByoConnection(code: string, provider = 'byoapp'): Promise<string> {
    const auth = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({
        provider,
        oauth_client: {
          ...BYO_CLIENT,
          auth_url: `${providerUrl}/authorize`,
          token_url: `${providerUrl}/token`,
        },
      })
      .expect(201);
    const cb = await request(app.getHttpServer())
      .post('/api/connections/oauth/callback')
      .send({ code, state: auth.body.state })
      .expect(201);
    expect(cb.body.connection.auth_type).toBe('oauth2');
    expect(cb.body.connection.provider).toBe(provider);
    expect(JSON.stringify(cb.body)).not.toContain('byo-secret'); // still no secret
    return cb.body.connection.id as string;
  }

  it('callback exchanges the code against the BYO client and stores an oauth2 connection', async () => {
    const id = await mintByoConnection('auth-code-1');
    const grant = new URLSearchParams(lastTokenBody);
    expect(grant.get('grant_type')).toBe('authorization_code');
    expect(grant.get('client_id')).toBe('byo-client'); // exchanged against the OWN client
    expect(grant.get('client_secret')).toBe('byo-secret');

    const cred = (await app.get(ConnectionsService).getCredential(await currentUserId(), id)) as {
      access_token?: string;
    };
    expect(cred.access_token).toBe(ACCESS_TOKEN);
  });

  it('refresh redeems against the STORED BYO client (own-client retained for refresh)', async () => {
    const id = await mintByoConnection('auth-code-expiring'); // near-expired + refresh token
    const connections = app.get(ConnectionsService);
    const userId = await currentUserId();
    const before = refreshGrants;

    const cred = (await connections.getCredential(userId, id)) as { access_token?: string };
    expect(cred.access_token).toBe(REFRESHED_TOKEN); // the refresh happened
    expect(refreshGrants).toBe(before + 1);

    // The refresh grant carried the user's OWN client creds, not any env client.
    const grant = new URLSearchParams(lastTokenBody);
    expect(grant.get('grant_type')).toBe('refresh_token');
    expect(grant.get('client_id')).toBe('byo-client');
    expect(grant.get('client_secret')).toBe('byo-secret');
  });

  // ─── Store-time SSRF / scheme guard on the user-supplied endpoints ───
  // 127.0.0.1 is allowlisted for the loopback fake provider, so these cases use non-allowlisted addresses.

  it('rejects a BYO token_url that resolves to a private/metadata address — with NO outbound request', async () => {
    const before = providerHits;
    const res = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({
        provider: 'byoapp',
        oauth_client: {
          ...BYO_CLIENT,
          auth_url: 'https://8.8.8.8/authorize', // public https, so token_url is what fails
          token_url: 'https://169.254.169.254/token', // https + link-local cloud metadata
        },
      })
      .expect(400);
    expect(res.body.detail).toBe(
      'OAuth token_url cannot be used: refusing to send a request to a private/internal address (169.254.169.254). An operator can allow it by adding 169.254.169.254 to ORCHESTR_HTTP_ALLOWED_HOSTS.',
    );
    // The flow is rejected at authorize, before any state is minted or fetched.
    expect(providerHits).toBe(before);
  });

  it('answers a callback whose token endpoint is refused at exchange with a 400 that says why, not a 500', async () => {
    const auth = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({
        provider: 'byoapp',
        oauth_client: {
          ...BYO_CLIENT,
          auth_url: `${providerUrl}/authorize`,
          token_url: providerUrl.replace('127.0.0.1', 'localhost') + '/token',
        },
      })
      .expect(201);
    const before = providerHits;
    const saved = process.env.ORCHESTR_HTTP_ALLOWED_HOSTS;
    process.env.ORCHESTR_HTTP_ALLOWED_HOSTS = '127.0.0.1';
    try {
      const res = await request(app.getHttpServer())
        .post('/api/connections/oauth/callback')
        .send({ code: 'auth-code-refused', state: auth.body.state })
        .expect(400);
      expect(res.body.detail).toBe(
        'The token exchange failed: refusing to send a request to a private/internal address (localhost). An operator can allow it by adding localhost to ORCHESTR_HTTP_ALLOWED_HOSTS.',
      );
    } finally {
      process.env.ORCHESTR_HTTP_ALLOWED_HOSTS = saved;
    }
    expect(providerHits).toBe(before);
  });

  it('rejects a BYO auth_url that is not https (a browser-redirect URL, guarded only at store time)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/connections/oauth/authorize')
      .send({
        provider: 'byoapp',
        oauth_client: {
          ...BYO_CLIENT,
          auth_url: 'http://8.8.8.8/authorize', // non-https
          token_url: 'https://8.8.8.8/token', // valid, so auth_url is what fails
        },
      })
      .expect(400);
    expect(res.body.detail).toMatch(/authorization_url must use https/);
  });

  describe('signing in again through the app a connection was made with', () => {
    const rows = () => app.get(DataSource).getRepository(ConnectionEntity);
    const again = (id: string, provider = 'byoapp') =>
      request(app.getHttpServer())
        .post('/api/connections/oauth/authorize')
        .send({ provider, same_app_as: id });
    const listed = async (id: string) => {
      const res = await request(app.getHttpServer()).get('/api/connections').expect(200);
      expect(JSON.stringify(res.body)).not.toContain('byo-secret');
      return (res.body as Array<{ id: string }>).find((c) => c.id === id);
    };

    it("uses the person's own app, its secret and all, and keeps it for the new connection", async () => {
      const old = await mintByoConnection('auth-code-1');
      const res = await again(old).expect(201);
      const url = new URL(res.body.authorize_url);
      expect(url.origin + url.pathname).toBe(`${providerUrl}/authorize`);
      expect(url.searchParams.get('client_id')).toBe('byo-client');
      expect(url.searchParams.get('scope')).toBe('read:data');
      expect(JSON.stringify(res.body)).not.toContain('byo-secret');

      const done = await request(app.getHttpServer())
        .post('/api/connections/oauth/callback')
        .send({ code: 'auth-code-again', state: res.body.state })
        .expect(201);
      expect(Object.fromEntries(new URLSearchParams(lastTokenBody))).toMatchObject({
        code: 'auth-code-again',
        client_id: 'byo-client',
        client_secret: 'byo-secret',
      });
      expect(done.body.connection.id).not.toBe(old);
      expect(await listed(done.body.connection.id as string)).toHaveProperty(
        'oauth_client.client_id',
        'byo-client',
      );
    });

    it("uses the operator's app for a connection made through that", async () => {
      const auth = await request(app.getHttpServer())
        .post('/api/connections/oauth/authorize')
        .send({ provider: 'acme' })
        .expect(201);
      const cb = await request(app.getHttpServer())
        .post('/api/connections/oauth/callback')
        .send({ code: 'auth-code-1', state: auth.body.state })
        .expect(201);
      const id = cb.body.connection.id as string;
      expect(await listed(id)).not.toHaveProperty('oauth_client');
      const res = await again(id, 'acme').expect(201);
      expect(new URL(res.body.authorize_url as string).searchParams.get('client_id')).toBe('acme-client');
    });

    it('says in the list what the own app is, all but its secret', async () => {
      expect(await listed(await mintByoConnection('auth-code-1'))).toHaveProperty('oauth_client', {
        client_id: 'byo-client',
        auth_url: `${providerUrl}/authorize`,
        token_url: `${providerUrl}/token`,
        scopes: ['read:data'],
        use_pkce: true,
      });
    });

    it('lists a connection whose own app can no longer be read, and asks for its details again', async () => {
      const id = await mintByoConnection('auth-code-1');
      const { oauthClient } = await rows().findOneByOrFail({ id });
      await rows().update({ id }, { oauthClient: `${oauthClient!.slice(0, -4)}AAA=` });
      expect(await listed(id)).toHaveProperty('oauth_client', {});
      const res = await again(id).expect(409);
      expect(res.body.detail).toBe(
        'The details of your own OAuth app can no longer be read — enter them again.',
      );
    });

    it("refuses someone else's connection, one of an organization, one of another app and one that is gone", async () => {
      const [theirs, shared, mine] = [
        await mintByoConnection('auth-code-1'),
        await mintByoConnection('auth-code-1'),
        await mintByoConnection('auth-code-1'),
      ];
      const { userId } = await rows().findOneByOrFail({ id: theirs });
      const em = app.get(DataSource).manager;
      const [other] = await em.query<Array<{ id: string }>>(
        `INSERT INTO users (id, email, name) VALUES (gen_random_uuid(), 'someone-else@example.com', 'Else') RETURNING id`,
      );
      const [org] = await em.query<Array<{ id: string }>>(
        `SELECT org_id AS id FROM org_members WHERE user_id = $1 LIMIT 1`,
        [userId],
      );
      await rows().update({ id: theirs }, { userId: other!.id });
      await rows().update({ id: shared }, { orgId: org!.id });

      const before = providerHits;
      await again(theirs).expect(404);
      await again(shared).expect(404);
      await again(mine, 'acme').expect(404);
      await again(randomUUID()).expect(404);
      await again('not-an-id').expect(400);
      expect(providerHits).toBe(before);
    });

    it('refuses a connection no sign-in made, though the operator has an app for it', async () => {
      const pasted = await request(app.getHttpServer())
        .post('/api/connections')
        .send({ provider: 'acme', credential: { token: 'pasted' } })
        .expect(201);
      const res = await again(pasted.body.id as string, 'acme').expect(400);
      expect(res.body.detail).toBe(
        "This connection wasn't made by signing in, so it has no app to use again.",
      );
    });

    it('checks the endpoints again, which an operator may have closed since', async () => {
      const id = await mintByoConnection('auth-code-1');
      const saved = process.env.ORCHESTR_HTTP_ALLOWED_HOSTS;
      process.env.ORCHESTR_HTTP_ALLOWED_HOSTS = '';
      try {
        const res = await again(id).expect(400);
        expect(res.body.detail).toMatch(/^OAuth token_url must use https/);
      } finally {
        process.env.ORCHESTR_HTTP_ALLOWED_HOSTS = saved;
      }
    });
  });

  describe('renewing one sign-in from several places at once', () => {
    const rows = () => app.get(DataSource).getRepository(ConnectionEntity);
    const DECLINED = 'The provider declined to renew access — reconnect this account.';

    const minted = {
      "the operator's app": () => mintConnection('auth-code-expired'),
      "a person's own app": () => mintByoConnection('auth-code-expired'),
    };
    const answers = {
      'the good answer first': { grantedAfterMs: 50, refusedAfterMs: 150 },
      'the refusal first': { grantedAfterMs: 150, refusedAfterMs: 50 },
    };

    let userId: string;
    const step = (id: string) =>
      app.get(ConnectionsService).getCredential(userId, id) as Promise<Record<string, unknown>>;
    const pressTest = (id: string) => request(app.getHttpServer()).post(`/api/connections/${id}/test`);
    const until = async (done: () => boolean): Promise<void> => {
      while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    /** Holds a renewal back until `count` callers have asked for one; returns what lets go of it. */
    const renewOnceAskedBy = (count: number): (() => void) => {
      type Renewing = Record<'renew' | 'refreshAndPersist', (...args: unknown[]) => Promise<unknown>>;
      const service: Renewing = app.get(ConnectionsService);
      const redeem = service.refreshAndPersist.bind(service);
      const asked = jest.spyOn(service, 'renew');
      const held = jest.spyOn(service, 'refreshAndPersist').mockImplementation(async (...args) => {
        await until(() => asked.mock.calls.length >= count);
        return redeem(...args);
      });
      return () => [asked, held].forEach((spy) => spy.mockRestore());
    };
    /** Another service's renewal of `id`, as it leaves the row: `access-elsewhere`, for an hour. */
    const renewElsewhere = async (id: string): Promise<void> => {
      const encryption = app.get(EncryptionService);
      const { credential } = await rows().findOneByOrFail({ id });
      const renewed = {
        ...(JSON.parse(encryption.decryptToken(credential)) as object),
        access_token: 'access-elsewhere',
        refresh_token: 'refresh-elsewhere',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      };
      await rows().update({ id }, { credential: encryption.encryptToken(JSON.stringify(renewed)) });
    };

    beforeEach(async () => {
      userId = await currentUserId();
      rotation = { live: REFRESH_TOKEN, redeemed: [], ...answers['the good answer first'] };
    });

    afterEach(() => {
      rotation = null;
      refreshReply = 'ok';
    });

    describe.each(Object.keys(minted) as Array<keyof typeof minted>)('through %s', (through) => {
      it.each(Object.keys(answers) as Array<keyof typeof answers>)(
        'two steps whose token has run out both get the new one, %s',
        async (order) => {
          const id = await minted[through]();
          Object.assign(rotation!, answers[order]);
          const both = await Promise.all([step(id), step(id)]);
          expect(both.map((credential) => credential.access_token)).toEqual(['access-1', 'access-1']);
          expect(rotation!.redeemed).toEqual([REFRESH_TOKEN]);
          expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
        },
      );

      it.each(Object.keys(answers) as Array<keyof typeof answers>)(
        'Test pressed while a step renews finds the connection working, %s',
        async (order) => {
          const id = await minted[through]();
          Object.assign(rotation!, answers[order]);
          const [credential, tested] = await Promise.all([step(id), pressTest(id).expect(200)]);
          expect(credential.access_token).toBe('access-1');
          expect(tested.body).toEqual({
            ok: true,
            status: 'active',
            detail: 'Access was renewed with the provider.',
          });
          expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
          expect((await step(id)).access_token).toBe(`access-${rotation!.redeemed.length}`);
        },
      );
    });

    it('a step that read the connection before a renewal and asks after it takes the token now stored', async () => {
      const id = await mintConnection('auth-code-expired');
      const before = await rows().findOneByOrFail({ id });
      await step(id);
      const read = jest.spyOn(app.get(DataSource).manager, 'findOne').mockResolvedValueOnce(before);
      try {
        expect((await step(id)).access_token).toBe('access-1');
      } finally {
        read.mockRestore();
      }
      expect(rotation!.redeemed).toEqual([REFRESH_TOKEN]);
    });

    it('Test renews a token that is still good for an hour', async () => {
      const id = await mintConnection('auth-code-expired');
      await step(id);
      await pressTest(id).expect(200);
      expect(rotation!.redeemed).toEqual([REFRESH_TOKEN, 'refresh-1']);
      expect((await step(id)).access_token).toBe('access-2');
    });

    it('a rename that read the connection before a renewal leaves the new token in place', async () => {
      const id = await mintConnection('auth-code-expired');
      const before = await rows().findOneByOrFail({ id });
      await step(id);
      const read = jest.spyOn(app.get(DataSource).manager, 'findOne').mockResolvedValueOnce(before);
      try {
        await app.get(ConnectionsService).rename(id, userId, 'Work');
      } finally {
        read.mockRestore();
      }
      expect(await listedRow(id)).toMatchObject({ display_name: 'Work' });
      expect((await step(id)).access_token).toBe('access-1');
      expect(rotation!.redeemed).toEqual([REFRESH_TOKEN]);
    });

    it('a step refused a token another service has redeemed goes on with the one that service stored', async () => {
      const id = await mintConnection('auth-code-expired');
      Object.assign(rotation!, { live: 'refresh-elsewhere', refusedAfterMs: 200 });
      const going = step(id);
      await until(() => rotation!.redeemed.length === 1);
      await renewElsewhere(id);
      expect((await going).access_token).toBe('access-elsewhere');
      expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
    });

    it('Test refused a token another service has redeemed leaves the connection active', async () => {
      const id = await mintConnection('auth-code-expired');
      Object.assign(rotation!, { live: 'refresh-elsewhere', refusedAfterMs: 200 });
      const going = pressTest(id).expect(200);
      const tested = going.then((res) => res.body as unknown);
      await until(() => rotation!.redeemed.length === 1);
      await renewElsewhere(id);
      expect(await tested).toMatchObject({ ok: true, status: 'active' });
      expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
    });

    it.each([
      ['invalid_grant', { status: 'expired', status_reason: DECLINED }],
      ['503', { status: 'active', status_reason: null }],
    ] as const)('two steps share one %s, and both fail', async (reply, left) => {
      const id = await mintConnection('auth-code-expired');
      refreshReply = reply;
      const before = refreshGrants;
      const release = renewOnceAskedBy(2);
      try {
        const both = await Promise.allSettled([step(id), step(id)]);
        expect(both.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
      } finally {
        release();
      }
      expect(refreshGrants).toBe(before + 1);
      expect(await listedRow(id)).toMatchObject(left);
    });

    /** The database refuses to store a renewed credential `times` times; counts the tries. */
    const refusingWrites = (times: number) => {
      const { manager } = app.get(DataSource);
      const update = manager.update.bind(manager);
      let tries = 0;
      const spy = jest.spyOn(manager, 'update').mockImplementation((entity, where, values) => {
        if (entity !== ConnectionEntity || !('credential' in values)) return update(entity, where, values);
        tries += 1;
        return tries <= times
          ? Promise.reject(new Error('Connection terminated unexpectedly'))
          : update(entity, where, values);
      });
      return { tries: () => tries, restore: () => spy.mockRestore() };
    };

    it('keeps the token the provider answered with when the database fails to store it at first', async () => {
      const id = await mintConnection('auth-code-expired');
      const writes = refusingWrites(2);
      try {
        expect((await step(id)).access_token).toBe('access-1');
        expect(writes.tries()).toBe(3);
      } finally {
        writes.restore();
      }
      expect((await step(id)).access_token).toBe('access-1');
      expect(rotation!.redeemed).toEqual([REFRESH_TOKEN]);
      expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
    });

    it('gives up after two seconds of a database that stores nothing, and calls nothing declined', async () => {
      const id = await mintConnection('auth-code-expired');
      const writes = refusingWrites(Infinity);
      const began = Date.now();
      try {
        await expect(step(id)).rejects.toThrow(/token refresh failed: Connection terminated unexpectedly/);
      } finally {
        writes.restore();
      }
      expect(Date.now() - began).toBeLessThan(3_000);
      expect(writes.tries()).toBeGreaterThanOrEqual(3);
      expect(writes.tries()).toBeLessThanOrEqual(6);
      expect(rotation!.redeemed).toEqual([REFRESH_TOKEN]);
      expect(await listedRow(id)).toMatchObject({ status: 'active', status_reason: null });
    });

    it('a renewal that failed holds up no later one, and each connection renews on its own', async () => {
      const [one, other] = [
        await mintConnection('auth-code-expired'),
        await mintConnection('auth-code-expired'),
      ];
      refreshReply = '503';
      await expect(step(one)).rejects.toThrow(/token refresh failed/);
      refreshReply = 'ok';
      rotation = null;
      const before = refreshGrants;
      const both = await Promise.all([step(one), step(other)]);
      expect(both.map((credential) => credential.access_token)).toEqual([REFRESHED_TOKEN, REFRESHED_TOKEN]);
      expect(refreshGrants).toBe(before + 2);
    });
  });
});

import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { FetchLike } from '@sarati/actions-sdk';
import { Client } from 'pg';
import { Agent, fetch as undiciFetch } from 'undici';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { CLIENT_DOCUMENT_FETCH } from '../src/mcp-auth/oauth-clients.service';
import { insertAccount, type Account } from './support/accounts';
import { loopbackCertificate } from './support/loopback-tls';
import { startSignIn, TestAgent, toolsOf } from './support/mcp-agent';
import { holdPort } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'agent-sign-in-cimd-e2e-secret-key-for-hs256-sessions';
const FRONTEND = 'http://127.0.0.1:3997';
const BUILD = ['workflow:read', 'workflow:write', 'run:dry'];

type Document = {
  status?: number;
  headers?: Record<string, string>;
  body: (self: string) => unknown;
  silent?: boolean;
};

const NOT_HELD = {
  error: 'invalid_grant',
  error_description: 'The refresh token is not one Sarati issued to this client, or it has ended.',
};

describe('agent sign-in with a client metadata document (e2e, a loopback https host reached through the test-only document fetch)', () => {
  let tls: ReturnType<typeof loopbackCertificate>;
  let host: Server;
  let origin: string;
  let trusting: Agent;
  let app: INestApplication;
  let base: string;
  let db: Client;
  let ada: Account;
  // Named by the agents and never called.
  const callback = 'http://127.0.0.1:33418/callback';
  const fetched: string[] = [];
  const documents = new Map<string, Document>();
  const urlOf = (path: string): string => `${origin}${path}`;

  const authorize = async (url: URL | string): Promise<URL> => {
    const res = await fetch(url, { redirect: 'manual' });
    expect(res.status).toBe(302);
    return new URL(res.headers.get('location')!);
  };
  const rawAuthorize = (clientId: string, redirectUri = callback): Promise<URL> =>
    authorize(
      `${base}/api/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        resource: `${base}/mcp`,
      }).toString()}`,
    );

  const named = (self: string): Record<string, unknown> => ({
    client_id: self,
    client_name: 'Document agent',
    redirect_uris: [callback],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });
  const approve = async (consent: URL): Promise<URLSearchParams> => {
    const res = await fetch(`${base}/api/oauth/requests/${consent.searchParams.get('request')}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ada.session}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopes: BUILD }),
    });
    expect(res.status).toBe(200);
    return new URL(((await res.json()) as { redirect_to: string }).redirect_to).searchParams;
  };
  /** Signs an agent in by the document at `path`, never cached; `beforeCode` runs once it is approved and before its code is exchanged. */
  const signIn = async (path: string, beforeCode: () => void = () => undefined): Promise<TestAgent> => {
    documents.set(path, { headers: { 'cache-control': 'no-store' }, body: named });
    const agent = new TestAgent(callback, 'Document agent', urlOf(path));
    const transport = await startSignIn(`${base}/mcp`, agent);
    const answer = await approve(await authorize(agent.authorizationUrl!));
    beforeCode();
    await transport.finishAuth(answer);
    return agent;
  };
  const form = async (
    path: string,
    fields: Record<string, string>,
  ): Promise<{ status: number; body: unknown }> => {
    const res = await fetch(`${base}${path}`, { method: 'POST', body: new URLSearchParams(fields) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const refresh = (clientId: string, token: string, extra = {}): ReturnType<typeof form> =>
    form('/api/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: token,
      client_id: clientId,
      resource: `${base}/mcp`,
      ...extra,
    });
  const rowsOf = async (agentUrl: string): Promise<unknown[]> =>
    (
      await db.query(
        `SELECT g.id, t.token_hash, t.used_at, t.expires_at FROM agent_grants g JOIN agent_tokens t ON t.grant_id = g.id
          WHERE g.client_id = $1 ORDER BY t.token_hash`,
        [agentUrl],
      )
    ).rows;
  const expireAccess = (agentUrl: string): Promise<unknown> =>
    db.query(
      `UPDATE agent_tokens SET expires_at = now() - interval '1 second'
        WHERE kind = 'access' AND grant_id IN (SELECT id FROM agent_grants WHERE client_id = $1)`,
      [agentUrl],
    );

  beforeAll(async () => {
    tls = loopbackCertificate();
    host = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      fetched.push(req.url ?? '');
      const doc = documents.get(req.url ?? '');
      if (doc?.silent) return;
      if (!doc) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(doc.status ?? 200, { 'content-type': 'application/json', ...doc.headers });
      res.end(JSON.stringify(doc.body(urlOf(req.url ?? ''))));
    });
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
    origin = `https://127.0.0.1:${(host.address() as AddressInfo).port}`;
    documents.set('/agent.json', { headers: { 'cache-control': 'max-age=600' }, body: named });
    documents.set('/uncached.json', { headers: { 'cache-control': 'no-store' }, body: named });
    documents.set('/mismatch.json', {
      body: (self) => ({ ...named(self), client_id: urlOf('/agent.json') }),
    });
    documents.set('/nameless.json', { body: (self) => ({ ...named(self), client_name: undefined }) });
    documents.set('/secret.json', {
      body: (self) => ({ ...named(self), token_endpoint_auth_method: 'client_secret_basic' }),
    });
    documents.set('/oversized.json', { body: (self) => ({ ...named(self), padding: 'x'.repeat(6 * 1024) }) });
    documents.set('/moved.json', {
      status: 302,
      headers: { location: urlOf('/agent.json') },
      body: () => ({}),
    });

    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    ada = await insertAccount(db, 'cimd', SECRET_KEY);
    const held = await holdPort();
    base = `http://127.0.0.1:${held.port}`;
    Object.assign(process.env, {
      DATABASE_URL: databaseUrl,
      PGBOSS_ENABLED: 'false',
      THROTTLE_LIMIT: '10000',
      MOCK_AUTH: 'false',
      DBOS_ENABLED: 'false',
      LOCAL_AUTH_ENABLED: 'true',
      SECRET_KEY,
      PUBLIC_BASE_URL: base,
      FRONTEND_URL: FRONTEND,
    });
    trusting = new Agent({ connect: { ca: tls.cert } });
    const documentFetch: FetchLike = (input, init) =>
      undiciFetch(String(input), { ...init, dispatcher: trusting });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CLIENT_DOCUMENT_FETCH)
      .useValue(documentFetch)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await held.handTo(app.getHttpServer());
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await trusting?.close();
    await db?.end();
    host?.closeAllConnections();
    await new Promise((resolve) => host?.close(resolve));
    if (tls) rmSync(tls.dir, { recursive: true, force: true });
    process.env.DATABASE_URL = ADMIN_URL;
    for (const name of ['PUBLIC_BASE_URL', 'FRONTEND_URL']) delete process.env[name];
  });

  it('signs an agent in by its metadata document URL alone, fetching the document once while its Cache-Control keeps it', async () => {
    const agent = new TestAgent(callback, 'Document agent', urlOf('/agent.json'));
    const mcp = `${base}/mcp`;
    const transport = await startSignIn(mcp, agent);
    expect(agent.authorizationUrl!.searchParams.get('client_id')).toBe(urlOf('/agent.json'));
    const consent = await authorize(agent.authorizationUrl!);

    const view = await fetch(`${base}/api/oauth/requests/${consent.searchParams.get('request')}`, {
      headers: { Authorization: `Bearer ${ada.session}` },
    });
    expect(await view.json()).toMatchObject({
      client_id: urlOf('/agent.json'),
      client_name: 'Document agent',
    });
    await transport.finishAuth(await approve(consent));

    expect(await toolsOf(mcp, agent)).toContain('orchestr_list_workflows');
    expect(fetched.filter((path) => path === '/agent.json')).toEqual(['/agent.json']);
  });

  it('fetches a document that says no-store each time it is needed', async () => {
    const before = fetched.length;
    await rawAuthorize(urlOf('/uncached.json'));
    await rawAuthorize(urlOf('/uncached.json'));
    expect(fetched.slice(before)).toEqual(['/uncached.json', '/uncached.json']);
  });

  it('identifies no client whose document names another client_id, has no name, wants a secret, is over 5 KB, redirects, or is missing', async () => {
    const followed = (): number => fetched.filter((path) => path === '/agent.json').length;
    const before = followed();
    for (const path of [
      '/mismatch.json',
      '/nameless.json',
      '/secret.json',
      '/oversized.json',
      '/moved.json',
      '/gone.json',
    ]) {
      expect((await rawAuthorize(urlOf(path))).href).toBe(`${FRONTEND}/oauth/authorize?problem=client`);
    }
    expect(followed()).toBe(before);
    expect((await rawAuthorize(`http://127.0.0.1:1/agent.json`)).href).toBe(
      `${FRONTEND}/oauth/authorize?problem=client`,
    );
    expect((await rawAuthorize(`${origin}/`)).href).toBe(`${FRONTEND}/oauth/authorize?problem=client`);
  });

  it('sends the browser nowhere the document does not list', async () => {
    expect((await rawAuthorize(urlOf('/agent.json'), 'https://attacker.example/callback')).href).toBe(
      `${FRONTEND}/oauth/authorize?problem=redirect`,
    );
  });

  describe('once an agent is connected', () => {
    const outages: [string, Document | undefined][] = [
      ['never answers', { silent: true, body: () => ({}) }],
      ['answers 503', { status: 503, body: () => ({}) }],
      ['answers 429', { status: 429, body: () => ({}) }],
      ['is gone', undefined],
    ];
    const breakDocument = (path: string, outage: Document | undefined): void => {
      if (outage) documents.set(path, outage);
      else documents.delete(path);
    };

    it.each(outages)(
      'keeps it connected while its document %s: refresh, its grace and revoke all hold',
      async (_, outage) => {
        const path = `/outage-${outages.findIndex(([, o]) => o === outage)}.json`;
        const url = urlOf(path);
        const agent = await signIn(path);
        breakDocument(path, outage);
        const reads = fetched.length;

        const first = agent.tokens()!;
        await expireAccess(url);
        expect(await toolsOf(`${base}/mcp`, agent)).toContain('orchestr_list_workflows');
        const second = agent.tokens()!;
        expect(second.refresh_token).not.toBe(first.refresh_token);
        expect(await refresh(url, first.refresh_token!)).toMatchObject({
          status: 200,
          body: { access_token: second.access_token, refresh_token: second.refresh_token },
        });

        const third = await refresh(url, second.refresh_token!);
        expect(third.status).toBe(200);
        expect(await form('/api/oauth/revoke', { token: second.refresh_token!, client_id: url })).toEqual({
          status: 200,
          body: null,
        });
        expect(await rowsOf(url)).toEqual([]);
        expect(await refresh(url, (third.body as { refresh_token: string }).refresh_token)).toEqual({
          status: 400,
          body: NOT_HELD,
        });
        expect(fetched.length).toBe(reads);
      },
    );

    it('ends it when a refresh token is reused past its minute, its document unreachable or not', async () => {
      const url = urlOf('/reused.json');
      const agent = await signIn('/reused.json');
      documents.delete('/reused.json');
      const first = agent.tokens()!.refresh_token!;
      expect((await refresh(url, first)).status).toBe(200);
      await db.query(
        `UPDATE agent_tokens SET used_at = used_at - interval '61 seconds'
          WHERE used_at IS NOT NULL AND grant_id IN (SELECT id FROM agent_grants WHERE client_id = $1)`,
        [url],
      );
      expect(await refresh(url, first)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
      expect(await rowsOf(url)).toEqual([]);
    });

    it('exchanges the code of an agent whose document went away after it was approved, and reads the document again for the next approval', async () => {
      const agent = await signIn('/approved.json', () => documents.delete('/approved.json'));
      expect(await toolsOf(`${base}/mcp`, agent)).toContain('orchestr_list_workflows');
      expect((await rawAuthorize(urlOf('/approved.json'))).href).toBe(
        `${FRONTEND}/oauth/authorize?problem=client`,
      );
    });

    it('answers a refresh token that is unknown, expired, revoked or another client’s alike, and leaves the rightful agent’s grant as it was', async () => {
      const url = urlOf('/rightful.json');
      const agent = await signIn('/rightful.json');
      const token = agent.tokens()!.refresh_token!;
      const before = await rowsOf(url);
      const reads = fetched.length;

      for (const stranger of [
        urlOf('/agent.json'),
        urlOf('/never-existed.json'),
        'https://agent.example/x.json',
      ]) {
        expect(await refresh(stranger, token)).toEqual({ status: 400, body: NOT_HELD });
        expect(await refresh(stranger, 'srt_never-issued')).toEqual({ status: 400, body: NOT_HELD });
        expect(await form('/api/oauth/revoke', { token, client_id: stranger })).toEqual({
          status: 200,
          body: null,
        });
        expect(await form('/api/oauth/revoke', { token: 'srt_never-issued', client_id: stranger })).toEqual({
          status: 200,
          body: null,
        });
      }
      expect(await refresh(url, 'srt_never-issued')).toEqual({ status: 400, body: NOT_HELD });
      expect(await rowsOf(url)).toEqual(before);
      expect(fetched.length).toBe(reads);

      const rotated = await refresh(url, token);
      expect(rotated.status).toBe(200);
      const live = (rotated.body as { refresh_token: string }).refresh_token;
      await db.query(
        `UPDATE agent_tokens SET expires_at = now() - interval '1 second'
          WHERE used_at IS NULL AND grant_id IN (SELECT id FROM agent_grants WHERE client_id = $1)`,
        [url],
      );
      expect(await refresh(url, live)).toEqual({ status: 400, body: NOT_HELD });
      await db.query('DELETE FROM agent_grants WHERE client_id = $1', [url]);
      expect(await refresh(url, live)).toEqual({ status: 400, body: NOT_HELD });
    });

    it('refuses a secret from an agent named by a document, which has none, and a client_id that is neither registered nor a document URL', async () => {
      const agent = await signIn('/secretive.json');
      const before = await rowsOf(urlOf('/secretive.json'));
      const unknown = { error: 'invalid_client', error_description: 'The client is not one Sarati knows.' };
      expect(
        await refresh(urlOf('/secretive.json'), agent.tokens()!.refresh_token!, {
          client_secret: 'scs_made-up',
        }),
      ).toEqual({
        status: 401,
        body: { error: 'invalid_client', error_description: 'Client authentication failed.' },
      });
      for (const id of ['agent', randomUUID(), 'http://agent.example/x.json', `${origin}/`]) {
        expect(await refresh(id, agent.tokens()!.refresh_token!)).toEqual({ status: 401, body: unknown });
      }
      expect(await rowsOf(urlOf('/secretive.json'))).toEqual(before);
    });
  });
});

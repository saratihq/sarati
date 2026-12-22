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
import { freePort } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'agent-sign-in-cimd-e2e-secret-key-for-hs256-sessions';
const FRONTEND = 'http://127.0.0.1:3997';
const BUILD = ['workflow:read', 'workflow:write', 'run:dry'];

type Document = { status?: number; headers?: Record<string, string>; body: (self: string) => unknown };

describe('agent sign-in with a client metadata document (e2e, a loopback https host reached through the test-only document fetch)', () => {
  let tls: ReturnType<typeof loopbackCertificate>;
  let host: Server;
  let origin: string;
  let trusting: Agent;
  let app: INestApplication;
  let base: string;
  let db: Client;
  let ada: Account;
  let callback: string;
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

  beforeAll(async () => {
    tls = loopbackCertificate();
    host = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      fetched.push(req.url ?? '');
      const doc = documents.get(req.url ?? '');
      if (!doc) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(doc.status ?? 200, { 'content-type': 'application/json', ...doc.headers });
      res.end(JSON.stringify(doc.body(urlOf(req.url ?? ''))));
    });
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
    origin = `https://127.0.0.1:${(host.address() as AddressInfo).port}`;
    callback = `http://127.0.0.1:${await freePort()}/callback`;
    const named = (self: string): Record<string, unknown> => ({
      client_id: self,
      client_name: 'Document agent',
      redirect_uris: [callback],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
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
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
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
    await app.listen(port, '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await trusting?.close();
    await db?.end();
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
    const handle = consent.searchParams.get('request')!;

    const view = await fetch(`${base}/api/oauth/requests/${handle}`, {
      headers: { Authorization: `Bearer ${ada.session}` },
    });
    expect(await view.json()).toMatchObject({
      client_id: urlOf('/agent.json'),
      client_name: 'Document agent',
    });
    const approved = await fetch(`${base}/api/oauth/requests/${handle}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ada.session}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopes: BUILD }),
    });
    expect(approved.status).toBe(200);
    await transport.finishAuth(
      new URL(((await approved.json()) as { redirect_to: string }).redirect_to).searchParams,
    );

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
});

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';

import {
  Client as McpClient,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { teamSecretHash } from '../src/auth/stored-secret';
import { configureApp } from '../src/bootstrap';
import { sweepAgentSignIn } from '../src/mcp-auth/agent-sign-in-sweep';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { addMember, insertAccount, sessionFor, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { pause, waitingIn } from './support/lock-probes';
import { agentTransport, callAs, startSignIn, TestAgent, toolsOf } from './support/mcp-agent';
import { toolDoc } from './support/tool-workflow';
import { holdPort } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'agent-sign-in-e2e-secret-key-for-hs256-sessions';
const FRONTEND = 'http://127.0.0.1:3998';
const BUILD = ['workflow:read', 'workflow:write', 'run:dry'];
const INVOKE = ['workflow:invoke'];
const ELEVEN_MINUTES_MS = 11 * 60_000;

const challengeOf = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');
const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');

interface TokenBody {
  access_token: string;
  refresh_token: string;
}

describe('agent sign-in (e2e, isolated DB, real MCP SDK OAuth client)', () => {
  let app: INestApplication;
  let db: Client;
  let base: string;
  let mcp: string;
  // Named by the agents and never called.
  const callback = 'http://127.0.0.1:33418/callback';
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (token: string, r: request.Test): request.Test => r.set('Authorization', `Bearer ${token}`);
  let calls = 0;
  /** An address of its own for each call, so a per-address limit is met only where a test means it. */
  const elsewhere = (): Record<string, string> => {
    calls += 1;
    return { 'X-Forwarded-For': `10.0.${calls >> 8}.${calls & 255}` };
  };
  const form = (path: string, fields: Record<string, string>): request.Test =>
    http().post(path).set(elsewhere()).type('form').send(fields);

  /** Follows the SDK's authorization URL as the person's browser would: to the consent page, or wherever it is sent. */
  const authorize = async (url: URL | string): Promise<URL> => {
    const res = await fetch(url, { redirect: 'manual', headers: elsewhere() });
    expect(res.status).toBe(302);
    return new URL(res.headers.get('location')!);
  };
  const handleOf = (consent: URL): string => {
    expect(`${consent.origin}${consent.pathname}`).toBe(`${FRONTEND}/oauth/authorize`);
    return consent.searchParams.get('request')!;
  };
  const approve = (
    session: string,
    handle: string,
    scopes: string[],
    extra: Record<string, unknown> = {},
  ): request.Test =>
    as(session, http().post(`/api/oauth/requests/${handle}/approve`)).send({ scopes, ...extra });

  /** Signs `agent` in as `who` through the SDK, approving `scopes`; the authorization response it was sent. */
  const signIn = async (agent: TestAgent, who: Account, scopes: string[]): Promise<URL> => {
    const transport = await startSignIn(mcp, agent);
    const approved = await approve(
      who.session,
      handleOf(await authorize(agent.authorizationUrl!)),
      scopes,
    ).expect(200);
    const answer = new URL(approved.body.redirect_to as string);
    await transport.finishAuth(answer.searchParams);
    return answer;
  };
  let registrations = 0;
  /** Registers from an address of its own, so the hourly per-address limit is met only where a test means it. */
  const register = (redirectUris: string[], extra: Record<string, unknown> = {}): request.Test =>
    http()
      .post('/api/oauth/register')
      .set('X-Forwarded-For', `198.51.100.${(registrations += 1)}`)
      .send({
        client_name: 'Raw agent',
        redirect_uris: redirectUris,
        token_endpoint_auth_method: 'none',
        ...extra,
      });
  const authorizationUrl = (params: Record<string, string>): string =>
    `${base}/api/oauth/authorize?${new URLSearchParams(params).toString()}`;
  const keyTools = async (key: string): Promise<string[]> => {
    const client = new McpClient({ name: 'agent-sign-in-e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcp), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    try {
      return (await client.listTools()).tools.map((t) => t.name).sort();
    } finally {
      await client.close();
    }
  };
  const grantsOf = async (userId: string): Promise<number> =>
    (
      await db.query<{ n: number }>('SELECT count(*)::int AS n FROM agent_grants WHERE user_id = $1', [
        userId,
      ])
    ).rows[0]!.n;
  const tokensOf = async (
    userId: string,
  ): Promise<{ access: number; refresh: number; liveRefresh: number }> =>
    (
      await db.query<{ access: number; refresh: number; liveRefresh: number }>(
        `SELECT count(*) FILTER (WHERE t.kind = 'access')::int AS access,
                count(*) FILTER (WHERE t.kind = 'refresh')::int AS refresh,
                count(*) FILTER (WHERE t.kind = 'refresh' AND t.used_at IS NULL)::int AS "liveRefresh"
           FROM agent_tokens t JOIN agent_grants g ON g.id = t.grant_id WHERE g.user_id = $1`,
        [userId],
      )
    ).rows[0]!;
  const refreshWith =
    (clientId: string) =>
    (token: string): request.Test =>
      form('/api/oauth/token', {
        grant_type: 'refresh_token',
        refresh_token: token,
        client_id: clientId,
        resource: mcp,
      });
  const mcpWith = (token: string): request.Test =>
    as(token, http().post('/mcp'))
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

  beforeAll(async () => {
    const held = await holdPort();
    base = `http://127.0.0.1:${held.port}`;
    mcp = `${base}/mcp`;
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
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
      TRUST_PROXY_HOPS: '1',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await held.handTo(app.getHttpServer());
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
    for (const name of ['PUBLIC_BASE_URL', 'FRONTEND_URL', 'TRUST_PROXY_HOPS']) delete process.env[name];
  });

  describe('discovery', () => {
    it('refuses /mcp without a token with a challenge naming its metadata and scopes, and serves that metadata and the authorization server’s', async () => {
      const bare = await http().post('/mcp').send({}).expect(401);
      expect(bare.headers['www-authenticate']).toBe(
        `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="workflow:read workflow:invoke"`,
      );

      for (const path of [
        '/.well-known/oauth-protected-resource/mcp',
        '/.well-known/oauth-protected-resource',
      ]) {
        const prm = await http().get(path).expect(200);
        expect(prm.body).toMatchObject({
          resource: mcp,
          authorization_servers: [base],
          bearer_methods_supported: ['header'],
        });
        expect(prm.body.scopes_supported).toEqual(expect.arrayContaining([...BUILD, ...INVOKE]));
        expect(prm.body.scopes_supported).not.toContain('key:manage');
      }
      await http().get('/.well-known/oauth-protected-resource/elsewhere').expect(404);

      const as8414 = await http().get('/.well-known/oauth-authorization-server').expect(200);
      expect(as8414.body).toMatchObject({
        issuer: base,
        authorization_endpoint: `${base}/api/oauth/authorize`,
        token_endpoint: `${base}/api/oauth/token`,
        registration_endpoint: `${base}/api/oauth/register`,
        revocation_endpoint: `${base}/api/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
      expect(as8414.body.token_endpoint_auth_methods_supported).toContain('none');
    });

    it('says an unknown token is invalid in the challenge, and a key without either door scope has insufficient scope', async () => {
      const unknown = await mcpWith('sat_not-a-token-sarati-issued').expect(401);
      expect(unknown.headers['www-authenticate']).toBe(
        `Bearer error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="workflow:read workflow:invoke"`,
      );
      const ada = await insertAccount(db, 'narrow-key', SECRET_KEY);
      const key = await insertApiKey(db, ada.id, ada.personalOrg, { scopes: ['connection:read'] });
      const narrow = await mcpWith(key).expect(403);
      expect(narrow.headers['www-authenticate']).toMatch(
        /^Bearer error="insufficient_scope", resource_metadata="/,
      );
    });
  });

  describe('signing in with the MCP SDK (Dynamic Client Registration)', () => {
    it('connects an agent with one approval, offering exactly the tools an API key with the same scopes is offered, for each of the two choices', async () => {
      const ada = await insertAccount(db, 'sdk-build', SECRET_KEY);
      const build = new TestAgent(callback, 'Build agent');
      const answer = await signIn(build, ada, BUILD);
      expect(answer.searchParams.get('iss')).toBe(base);
      expect(answer.searchParams.get('state')).toBe('e2e-state');
      expect(build.tokens()).toMatchObject({ token_type: 'Bearer', scope: BUILD.join(' ') });
      expect(build.tokens()!.access_token).toMatch(/^sat_/);
      expect(build.tokens()!.refresh_token).toMatch(/^srt_/);

      const buildKey = await insertApiKey(db, ada.id, ada.personalOrg, { scopes: BUILD });
      const tools = await toolsOf(mcp, build);
      expect(tools).toEqual(await keyTools(buildKey));
      expect(tools).toEqual(
        expect.arrayContaining([
          'orchestr_edit_workflow',
          'orchestr_list_workflows',
          'orchestr_test_workflow',
        ]),
      );
      expect(tools).not.toContain('orchestr_list_connections');
      const listed = await callAs(mcp, build, 'orchestr_list_workflows');
      expect(listed.isError).toBeFalsy();
      expect(listed.structuredContent).toMatchObject({ workflows: [] });

      await as(ada.session, http().post('/api/deploy'))
        .send({ workflow_json: toolDoc('greet_person') })
        .expect(201);
      const invoke = new TestAgent(callback, 'Tools agent');
      await signIn(invoke, ada, INVOKE);
      const invokeKey = await insertApiKey(db, ada.id, ada.personalOrg, { scopes: INVOKE });
      expect(await toolsOf(mcp, invoke)).toEqual(['greet_person']);
      expect(await keyTools(invokeKey)).toEqual(['greet_person']);

      const connected = await as(ada.session, http().get('/api/connected-agents')).expect(200);
      expect(
        (connected.body.connected_agents as Array<Record<string, unknown>>).map((a) => [
          a.client_name,
          a.scopes,
        ]),
      ).toEqual([
        ['Tools agent', INVOKE],
        ['Build agent', BUILD],
      ]);
      expect(
        (await db.query('SELECT DISTINCT org_id FROM agent_grants WHERE user_id = $1', [ada.id])).rows,
      ).toEqual([{ org_id: ada.personalOrg }]);
    });

    it('is told so, with nothing to sign in to, while its shared workspace has agents turned off, renews its token meanwhile, and works again on the same connection', async () => {
      const cy = await insertAccount(db, 'sdk-paused', SECRET_KEY);
      const agent = new TestAgent(callback, 'Cursor');
      await signIn(agent, cy, BUILD);
      const team = (await app.get(OrgManagementService).createOrg(cy.id, 'Acme Studio')).id;
      // Approved for the personal workspace, the only one while the door is shut, and moved.
      await db.query('UPDATE agent_grants SET org_id = $2, scopes = $3::json WHERE user_id = $1', [
        cy.id,
        team,
        JSON.stringify(['workflow:view', 'workflow:propose', 'run:preview']),
      ]);
      for (const secret of [agent.tokens()!.access_token, agent.tokens()!.refresh_token!]) {
        await db.query('UPDATE agent_tokens SET token_hash = $2 WHERE token_hash = $1', [
          hashOf(secret),
          teamSecretHash(secret),
        ]);
      }
      const turn = (paused: boolean): request.Test =>
        as(cy.session, http().put(`/api/orgs/${team}/agents`))
          .send({ paused })
          .expect(200);
      const client = new McpClient({ name: 'agent-sign-in-e2e', version: '1.0.0' });
      await client.connect(agentTransport(mcp, agent));
      const call = (): Promise<unknown> =>
        client.callTool({ name: 'orchestr_list_workflows', arguments: {} });
      const told = /An owner or admin of Acme Studio has turned assistants off there/;
      const asked = agent.authorizationUrl;
      try {
        expect(await call()).toMatchObject({ structuredContent: { workflows: [] } });
        await turn(true);
        await expect(call()).rejects.toThrow(told);

        const first = agent.tokens()!;
        await db.query(
          `UPDATE agent_tokens SET expires_at = now() - interval '1 second'
            WHERE kind = 'access' AND grant_id IN (SELECT id FROM agent_grants WHERE user_id = $1)`,
          [cy.id],
        );
        await expect(call()).rejects.toThrow(told);
        expect(agent.tokens()!.access_token).not.toBe(first.access_token);

        await turn(false);
        expect(await call()).toMatchObject({ structuredContent: { workflows: [] } });
      } finally {
        await client.close();
      }
      expect(agent.authorizationUrl).toBe(asked);
      expect(await grantsOf(cy.id)).toBe(1);
    });

    it('refreshes an expired access token through the SDK, rotating the refresh token; within a minute the one it replaced gets that same pair back, after that it disconnects the agent', async () => {
      const bo = await insertAccount(db, 'sdk-refresh', SECRET_KEY);
      const agent = new TestAgent(callback);
      await signIn(agent, bo, BUILD);
      const first = agent.tokens()!;
      await db.query(
        `UPDATE agent_tokens SET expires_at = now() - interval '1 second'
          WHERE kind = 'access' AND grant_id IN (SELECT id FROM agent_grants WHERE user_id = $1)`,
        [bo.id],
      );
      expect((await mcpWith(first.access_token).expect(401)).body.code).toBe('token_expired');

      expect(await toolsOf(mcp, agent)).toContain('orchestr_list_workflows');
      const second = agent.tokens()!;
      expect(second.refresh_token).not.toBe(first.refresh_token);
      expect(second.access_token).not.toBe(first.access_token);
      const rowsBefore = await tokensOf(bo.id);

      const reuse = refreshWith(agent.clientInformation()!.client_id);
      const sequential = [];
      for (let i = 0; i < 3; i += 1) sequential.push((await reuse(first.refresh_token!).expect(200)).body);
      const concurrent = await Promise.all(
        [1, 2, 3].map(async () => (await reuse(first.refresh_token!).expect(200)).body),
      );
      for (const again of [...sequential, ...concurrent] as Array<Record<string, unknown>>) {
        expect(again).toMatchObject({
          access_token: second.access_token,
          refresh_token: second.refresh_token,
          token_type: 'Bearer',
        });
        expect(again.expires_in).toBeGreaterThan(3500);
        expect(again.expires_in).toBeLessThanOrEqual(3600);
      }
      expect(await tokensOf(bo.id)).toEqual(rowsBefore);
      expect(rowsBefore).toEqual({ access: 2, refresh: 2, liveRefresh: 1 });
      expect(await grantsOf(bo.id)).toBe(1);
      await mcpWith(second.access_token).expect(200);

      await db.query(
        `UPDATE agent_tokens SET used_at = used_at - interval '61 seconds' WHERE token_hash = $1`,
        [hashOf(first.refresh_token!)],
      );
      expect((await reuse(first.refresh_token!).expect(400)).body.error).toBe('invalid_grant');
      expect(await grantsOf(bo.id)).toBe(0);
      await mcpWith(second.access_token).expect(401);
      await expect(toolsOf(mcp, agent)).rejects.toBeInstanceOf(UnauthorizedError);
    });

    it('disconnects the agent when a refresh token is reused after the pair it was rotated into has itself been rotated, even within the minute', async () => {
      const di = await insertAccount(db, 'sdk-refresh-twice', SECRET_KEY);
      const agent = new TestAgent(callback);
      await signIn(agent, di, BUILD);
      const refresh = refreshWith(agent.clientInformation()!.client_id);
      const first = agent.tokens()!.refresh_token!;
      const second = (await refresh(first).expect(200)).body as {
        access_token: string;
        refresh_token: string;
      };
      const third = (await refresh(second.refresh_token).expect(200)).body as {
        access_token: string;
        refresh_token: string;
      };
      expect((await refresh(second.refresh_token).expect(200)).body).toMatchObject({
        access_token: third.access_token,
        refresh_token: third.refresh_token,
      });
      expect((await refresh(first).expect(400)).body.error).toBe('invalid_grant');
      expect(await grantsOf(di.id)).toBe(0);
      await mcpWith(third.access_token).expect(401);
    });

    it('gives refreshes racing on one unused refresh token one single pair between them, so the agent keeps one live chain', async () => {
      const ed = await insertAccount(db, 'sdk-refresh-race', SECRET_KEY);
      const agent = new TestAgent(callback);
      await signIn(agent, ed, BUILD);
      const refresh = refreshWith(agent.clientInformation()!.client_id);
      const token = agent.tokens()!.refresh_token!;
      const locker = new Client({ connectionString: process.env.DATABASE_URL });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query('SELECT 1 FROM agent_grants WHERE user_id = $1 FOR UPDATE', [ed.id]);
        const answers = [1, 2, 3].map(async () => (await refresh(token).expect(200)).body as TokenBody);
        while ((await waitingIn(db, /agent_/)).length < 3) await pause(25);
        await locker.query('COMMIT');
        const [one, ...others] = await Promise.all(answers);
        for (const other of others) {
          expect(other).toMatchObject({ access_token: one!.access_token, refresh_token: one!.refresh_token });
        }
      } finally {
        await locker.end();
      }
      expect(await tokensOf(ed.id)).toEqual({ access: 2, refresh: 2, liveRefresh: 1 });
    });

    it('keeps the pair a rotation issued only sealed, and the sweep drops it once its minute is over', async () => {
      const cy = await insertAccount(db, 'sdk-refresh-sealed', SECRET_KEY);
      const agent = new TestAgent(callback);
      await signIn(agent, cy, BUILD);
      const first = agent.tokens()!.refresh_token!;
      const second = (await refreshWith(agent.clientInformation()!.client_id)(first).expect(200)).body as {
        access_token: string;
        refresh_token: string;
      };
      const sealedOf = async (): Promise<string | null> =>
        (
          await db.query<{ successor_sealed: string | null }>(
            'SELECT successor_sealed FROM agent_tokens WHERE token_hash = $1',
            [hashOf(first)],
          )
        ).rows[0]!.successor_sealed;
      const sealed = await sealedOf();
      expect(sealed).toEqual(expect.any(String));
      expect(sealed).not.toContain(second.refresh_token);
      expect(sealed).not.toContain(second.access_token);

      await sweepAgentSignIn(app.get(DataSource).manager);
      expect(await sealedOf()).toBe(sealed);
      await db.query(
        `UPDATE agent_tokens SET used_at = used_at - interval '61 seconds' WHERE token_hash = $1`,
        [hashOf(first)],
      );
      await sweepAgentSignIn(app.get(DataSource).manager);
      expect(await sealedOf()).toBeNull();
      await mcpWith(second.access_token).expect(200);
    });

    it('disconnects an agent from Settings, and one through the revocation endpoint: its next call is refused', async () => {
      const cy = await insertAccount(db, 'sdk-revoke', SECRET_KEY);
      const fromSettings = new TestAgent(callback, 'Settings agent');
      await signIn(fromSettings, cy, BUILD);
      const viaEndpoint = new TestAgent(callback, 'Revoked agent');
      await signIn(viaEndpoint, cy, INVOKE);

      const listed = await as(cy.session, http().get('/api/connected-agents')).expect(200);
      const settingsId = (listed.body.connected_agents as Array<{ id: string; client_name: string }>).find(
        (a) => a.client_name === 'Settings agent',
      )!.id;
      await as(cy.session, http().delete(`/api/connected-agents/${settingsId}`)).expect(200);
      await mcpWith(fromSettings.tokens()!.access_token).expect(401);
      await expect(toolsOf(mcp, fromSettings)).rejects.toBeInstanceOf(UnauthorizedError);

      await form('/api/oauth/revoke', {
        token: viaEndpoint.tokens()!.refresh_token!,
        client_id: viaEndpoint.clientInformation()!.client_id,
      }).expect(200);
      await mcpWith(viaEndpoint.tokens()!.access_token).expect(401);
      expect(await grantsOf(cy.id)).toBe(0);
    });
  });

  describe('refusals', () => {
    let clientId: string;
    let verifier: string;
    const params = (overrides: Record<string, string> = {}): Record<string, string> => ({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: callback,
      code_challenge: challengeOf(verifier),
      code_challenge_method: 'S256',
      resource: mcp,
      state: 'raw-state',
      ...overrides,
    });
    /** A code approved for `who`, through the raw endpoints. */
    const codeFor = async (who: Account, overrides: Record<string, string> = {}): Promise<string> => {
      const approved = await approve(
        who.session,
        handleOf(await authorize(authorizationUrl(params(overrides)))),
        BUILD,
      ).expect(200);
      return new URL(approved.body.redirect_to as string).searchParams.get('code')!;
    };
    const redeem = (code: string, overrides: Record<string, string> = {}): request.Test =>
      form('/api/oauth/token', {
        grant_type: 'authorization_code',
        code,
        redirect_uri: callback,
        code_verifier: verifier,
        client_id: clientId,
        resource: mcp,
        ...overrides,
      });

    beforeAll(async () => {
      clientId = (await register([callback]).expect(201)).body.client_id as string;
      verifier = randomBytes(32).toString('base64url');
    });

    it('sends a request for another resource, without PKCE, or with plain PKCE back refused, naming the issuer and state', async () => {
      const cases: Array<[Record<string, string>, string]> = [
        [{ resource: 'https://elsewhere.example/mcp' }, 'invalid_target'],
        [{ resource: `${base}/api` }, 'invalid_target'],
        [{ code_challenge_method: 'plain', code_challenge: verifier }, 'invalid_request'],
        [{ code_challenge: '' }, 'invalid_request'],
        [{ response_type: 'token' }, 'unsupported_response_type'],
      ];
      for (const [overrides, error] of cases) {
        const sent = await authorize(authorizationUrl(params(overrides)));
        expect(`${sent.origin}${sent.pathname}`).toBe(callback);
        expect([
          sent.searchParams.get('error'),
          sent.searchParams.get('iss'),
          sent.searchParams.get('state'),
        ]).toEqual([error, base, 'raw-state']);
      }
      const missingMethod = params();
      delete (missingMethod as Partial<Record<string, string>>).code_challenge_method;
      expect((await authorize(authorizationUrl(missingMethod))).searchParams.get('error')).toBe(
        'invalid_request',
      );
      const noResource = params();
      delete (noResource as Partial<Record<string, string>>).resource;
      expect((await authorize(authorizationUrl(noResource))).searchParams.get('error')).toBe(
        'invalid_target',
      );
      for (const state of ['nul\u0000state', 'line\nbreak', 'é', 's'.repeat(2049)]) {
        const sent = await authorize(authorizationUrl(params({ state })));
        expect(`${sent.origin}${sent.pathname}`).toBe(callback);
        expect([sent.searchParams.get('error'), sent.searchParams.has('state')]).toEqual([
          'invalid_request',
          false,
        ]);
      }
    });

    it('sends a faulty request from a client with a web redirect URI to the consent page, never to that URI', async () => {
      const web = 'https://agent.example/callback';
      const webClient = (await register([web]).expect(201)).body.client_id as string;
      const missingType = params({ client_id: webClient, redirect_uri: web });
      delete (missingType as Partial<Record<string, string>>).response_type;
      for (const query of [
        missingType,
        params({ client_id: webClient, redirect_uri: web, response_type: 'token' }),
        params({ client_id: webClient, redirect_uri: web, code_challenge_method: 'plain' }),
        params({ client_id: webClient, redirect_uri: web, resource: 'https://elsewhere.example/mcp' }),
        params({ client_id: webClient, redirect_uri: web, state: 'nul\u0000state' }),
      ]) {
        expect((await authorize(authorizationUrl(query))).href).toBe(
          `${FRONTEND}/oauth/authorize?problem=request`,
        );
      }
      expect(
        (
          await authorize(authorizationUrl(params({ client_id: webClient, redirect_uri: web })))
        ).searchParams.get('request'),
      ).toBeTruthy();
    });

    it('never sends the browser to a redirect URI the client did not register, nor for a client Sarati cannot identify', async () => {
      for (const [overrides, problem] of [
        [{ redirect_uri: 'https://attacker.example/callback' }, 'redirect'],
        [{ redirect_uri: `${callback}/../elsewhere` }, 'redirect'],
        [{ redirect_uri: 'http://localhost.attacker.example/callback' }, 'redirect'],
        [{ client_id: '00000000-0000-4000-8000-000000000000' }, 'client'],
        [{ client_id: 'not-a-client' }, 'client'],
      ] as Array<[Record<string, string>, string]>) {
        const sent = await authorize(authorizationUrl(params(overrides)));
        expect(sent.href).toBe(`${FRONTEND}/oauth/authorize?problem=${problem}`);
      }
      const otherPort = new URL(callback);
      otherPort.port = String(Number(otherPort.port) + 1);
      expect(
        (await authorize(authorizationUrl(params({ redirect_uri: otherPort.href })))).searchParams.get(
          'request',
        ),
      ).toBeTruthy();

      const longest = `http://127.0.0.1/${'a'.repeat(2048 - 'http://127.0.0.1/'.length)}`;
      const longClient = (await register([longest]).expect(201)).body.client_id as string;
      for (const [client, redirectUri] of [
        [longClient, longest.replace('127.0.0.1/', '127.0.0.1:65535/')],
        [clientId, `${otherPort.href}\u0000`],
        [clientId, `${callback} `],
      ]) {
        const sent = await authorize(
          authorizationUrl(params({ client_id: client!, redirect_uri: redirectUri! })),
        );
        expect(sent.href).toBe(`${FRONTEND}/oauth/authorize?problem=redirect`);
      }
      expect(
        (
          await authorize(authorizationUrl(params({ client_id: longClient, redirect_uri: longest })))
        ).searchParams.get('request'),
      ).toBeTruthy();
    });

    it('redeems a code once, for its own verifier, redirect URI and resource; a second redemption disconnects the agent', async () => {
      const dee = await insertAccount(db, 'raw-code', SECRET_KEY);
      const code = await codeFor(dee);
      const wrong: Array<[Record<string, string>, string]> = [
        [{ code_verifier: randomBytes(32).toString('base64url') }, 'invalid_grant'],
        [{ code_verifier: '' }, 'invalid_request'],
        [{ redirect_uri: `${callback}x` }, 'invalid_grant'],
        [{ resource: 'https://elsewhere.example/mcp' }, 'invalid_target'],
      ];
      for (const [overrides, error] of wrong) {
        expect((await redeem(code, overrides).expect(400)).body.error).toBe(error);
      }
      const tokens = await redeem(code).expect(200);
      expect(tokens.headers['cache-control']).toBe('no-store');
      expect(tokens.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: BUILD.join(' ') });
      await mcpWith(tokens.body.access_token as string).expect(200);

      expect((await redeem(code).expect(400)).body.error).toBe('invalid_grant');
      await mcpWith(tokens.body.access_token as string).expect(401);
      expect(await grantsOf(dee.id)).toBe(0);
    });

    it('answers a code that is unknown, expired or another client’s alike, and leaves it good for the client it was issued to', async () => {
      const lou = await insertAccount(db, 'code-not-held', SECRET_KEY);
      const code = await codeFor(lou);
      const other = (await register([callback]).expect(201)).body.client_id as string;
      const refused = async (...args: Parameters<typeof redeem>): Promise<void> => {
        expect((await redeem(...args).expect(400)).body).toEqual({
          error: 'invalid_grant',
          error_description: 'The code is not one Sarati issued to this client, or it has ended.',
        });
      };
      for (const client_id of [other, 'https://agent.example/client.json']) {
        await refused(code, { client_id });
        await refused('sac_never-issued', { client_id });
      }
      await redeem(code).expect(200);

      const late = await codeFor(lou);
      await db.query(
        `UPDATE agent_grants SET code_expires_at = now() - interval '1 second'
          WHERE user_id = $1 AND code_redeemed_at IS NULL`,
        [lou.id],
      );
      await refused(late);
    });

    it('binds a token to /mcp alone: the REST API refuses it, and /mcp refuses one bound to another resource', async () => {
      const eve = await insertAccount(db, 'raw-audience', SECRET_KEY);
      const access = (await redeem(await codeFor(eve)).expect(200)).body.access_token as string;
      await as(access, http().get('/api/workflows')).expect(401);
      await as(access, http().get('/api/api-keys')).expect(401);
      await mcpWith(access).expect(200);
      await db.query(`UPDATE agent_grants SET resource = 'http://127.0.0.1:1/mcp' WHERE user_id = $1`, [
        eve.id,
      ]);
      const refused = await mcpWith(access).expect(401);
      expect(refused.headers['www-authenticate']).toMatch(/^Bearer error="invalid_token"/);
    });

    it('approves only from a session confirmed in the last 10 minutes, never with a key, and only in the person’s own personal workspace', async () => {
      const fay = await insertAccount(db, 'raw-reverify', SECRET_KEY);
      const handle = handleOf(await authorize(authorizationUrl(params())));
      const stale = await sessionFor(db, fay.id, SECRET_KEY, { verifiedAgoMs: ELEVEN_MINUTES_MS });
      expect((await approve(stale, handle, BUILD).expect(403)).body.code).toBe('reauth_required');
      const key = await insertApiKey(db, fay.id, fay.personalOrg);
      expect((await approve(key, handle, BUILD).expect(403)).body.code).toBe('session_required');
      expect((await approve(fay.session, handle, ['key:manage']).expect(400)).body.detail).toMatch(
        /cannot be granted/,
      );
      expect(await grantsOf(fay.id)).toBe(0);

      const view = await as(fay.session, http().get(`/api/oauth/requests/${handle}`)).expect(200);
      expect(view.body).toMatchObject({
        client_name: 'Raw agent',
        client_id: clientId,
        redirect_host: '127.0.0.1',
      });
      const team = (await app.get(OrgManagementService).createOrg(fay.id, 'Fay team')).id;
      const stranger = await insertAccount(db, 'raw-stranger', SECRET_KEY);
      for (const named of [team, stranger.personalOrg]) {
        const another = handleOf(await authorize(authorizationUrl(params())));
        await approve(fay.session, another, BUILD, { org_id: named }).expect(200);
      }
      await approve(fay.session, handle, BUILD).expect(200);
      expect((await approve(fay.session, handle, BUILD).expect(404)).body.code).toBe('request_ended');
      expect((await db.query('SELECT org_id FROM agent_grants WHERE user_id = $1', [fay.id])).rows).toEqual([
        { org_id: fay.personalOrg },
        { org_id: fay.personalOrg },
        { org_id: fay.personalOrg },
      ]);
    });

    it('sends a denial back as access_denied with the issuer and state', async () => {
      const gus = await insertAccount(db, 'raw-deny', SECRET_KEY);
      const handle = handleOf(await authorize(authorizationUrl(params())));
      const denied = await as(gus.session, http().post(`/api/oauth/requests/${handle}/deny`)).expect(200);
      const sent = new URL(denied.body.redirect_to as string);
      expect([
        sent.searchParams.get('error'),
        sent.searchParams.get('iss'),
        sent.searchParams.get('state'),
      ]).toEqual(['access_denied', base, 'raw-state']);
      await as(gus.session, http().get(`/api/oauth/requests/${handle}`)).expect(404);
    });

    it('keeps an agent when its holder leaves a team, and ends it with their account', async () => {
      const hal = await insertAccount(db, 'raw-team-owner', SECRET_KEY);
      const team = (await app.get(OrgManagementService).createOrg(hal.id, 'Team')).id;
      const ivy = await insertAccount(db, 'raw-member', SECRET_KEY);
      await addMember(db, team, ivy.id, 'member');
      const access = (await redeem(await codeFor(ivy)).expect(200)).body.access_token as string;

      await as(ivy.session, http().delete(`/api/orgs/${team}/members/${ivy.id}`)).expect(200);
      await mcpWith(access).expect(200);

      await as(ivy.session, http().post('/api/account/deletion'))
        .send({ confirm_email: ivy.email })
        .expect(202);
      await mcpWith(access).expect(401);
      expect(await grantsOf(ivy.id)).toBe(0);
    });

    it('registers only https or loopback redirect URIs, and at most 20 clients an hour from one address', async () => {
      for (const uris of [['http://example.com/cb'], ['https://example.com/cb#frag'], [], ['not a url']]) {
        expect((await register(uris).expect(400)).body.error).toBe('invalid_redirect_uri');
      }
      expect((await register([callback], { grant_types: ['implicit'] }).expect(400)).body.error).toBe(
        'invalid_client_metadata',
      );
      const confidential = await register(['https://agent.example/cb'], {
        token_endpoint_auth_method: 'client_secret_basic',
      }).expect(201);
      expect(confidential.body.client_secret).toMatch(/^scs_/);

      const clients = async (): Promise<number> =>
        (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM agent_oauth_clients')).rows[0]!.n;
      const registered = await clients();
      const long = (n: number): string => `https://agent.example/${String(n).repeat(1990)}`;
      for (const [uris, extra] of [
        [[long(1), long(2), long(3)], {}],
        [['https://agent.example/cb'], { client_name: 'n'.repeat(5 * 1024) }],
        [['https://agent.example/cb'], { padding: 'p'.repeat(5 * 1024) }],
      ] as Array<[string[], Record<string, unknown>]>) {
        expect((await register(uris, extra).expect(400)).body).toEqual({
          error: 'invalid_client_metadata',
          error_description: 'The client metadata is larger than 5 KB',
        });
      }
      await register([long(1), long(2)]).expect(201);
      expect(await clients()).toBe(registered + 1);

      const from = '203.0.113.20';
      for (let i = 0; i < 20; i++) await register([callback]).set('X-Forwarded-For', from).expect(201);
      await register([callback]).set('X-Forwarded-For', from).expect(429);
      await register([callback]).set('X-Forwarded-For', '203.0.113.21').expect(201);
    });

    it('forgets a registration nobody approved after a day, and one once approved after 30 days with no agent left', async () => {
      const kit = await insertAccount(db, 'raw-sweep', SECRET_KEY);
      const fresh = (await register([callback]).expect(201)).body.client_id as string;
      const unapproved = (await register([callback]).expect(201)).body.client_id as string;
      const approved = (await register([callback]).expect(201)).body.client_id as string;
      const handle = handleOf(await authorize(authorizationUrl(params({ client_id: approved }))));
      await approve(kit.session, handle, BUILD).expect(200);
      await db.query('DELETE FROM agent_grants WHERE user_id = $1', [kit.id]);
      const age = async (client: string, interval: string): Promise<void> => {
        await db.query(
          `UPDATE agent_oauth_clients SET created_at = now() - $2::interval WHERE client_id = $1`,
          [client, interval],
        );
      };
      await age(fresh, '23 hours');
      await age(unapproved, '25 hours');
      await age(approved, '25 hours');
      const kept = async (): Promise<string[]> =>
        (
          await db.query<{ client_id: string }>(
            'SELECT client_id FROM agent_oauth_clients WHERE client_id = ANY($1)',
            [[fresh, unapproved, approved]],
          )
        ).rows
          .map((r) => r.client_id)
          .sort();

      await sweepAgentSignIn(app.get(DataSource).manager);
      expect(await kept()).toEqual([fresh, approved].sort());
      await age(approved, '31 days');
      await sweepAgentSignIn(app.get(DataSource).manager);
      expect(await kept()).toEqual([fresh]);
    });

    it('fetches no client metadata document from a host the operator allowlist lets past the SSRF guard, nor another private one, and none at all for a token request, whose answer says nothing about the client', async () => {
      expect(process.env.ORCHESTR_HTTP_ALLOWED_HOSTS?.split(',')).toEqual(
        expect.arrayContaining(['127.0.0.1', 'localhost']),
      );
      let connections = 0;
      const host = createServer((socket) => {
        connections += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
      const port = (host.address() as AddressInfo).port;
      try {
        for (const documentUrl of [
          `https://127.0.0.1:${port}/agent.json`,
          `https://localhost:${port}/agent.json`,
          `https://[::ffff:7f00:1]:${port}/agent.json`,
        ]) {
          expect((await authorize(authorizationUrl(params({ client_id: documentUrl })))).href).toBe(
            `${FRONTEND}/oauth/authorize?problem=client`,
          );
          const token = await form('/api/oauth/token', {
            grant_type: 'refresh_token',
            refresh_token: 'srt_never-issued',
            client_id: documentUrl,
            resource: mcp,
          }).expect(400);
          expect(token.body).toEqual({
            error: 'invalid_grant',
            error_description: 'The refresh token is not one Sarati issued to this client, or it has ended.',
          });
        }
        expect(connections).toBe(0);
      } finally {
        await new Promise((resolve) => host.close(resolve));
      }
    });

    describe('what is recorded of an agent', () => {
      interface Recorded {
        type: string;
        org_id: string;
        actor_user_id: string | null;
        actor_type: string;
        subject_type: string;
        subject_id: string;
        payload: Record<string, unknown>;
      }
      const recorded = async (who: Account): Promise<Recorded[]> =>
        (
          await db.query<Recorded>(
            `SELECT type, org_id, actor_user_id, actor_type, subject_type, subject_id, payload FROM domain_events
              WHERE type LIKE 'agent.%' AND payload ->> 'user_id' = $1 ORDER BY created_at, id`,
            [who.id],
          )
        ).rows;
      const connect = async (who: Account): Promise<{ id: string; code: string; tokens: TokenBody }> => {
        const code = await codeFor(who);
        const tokens = (await redeem(code).expect(200)).body as TokenBody;
        const { rows } = await db.query<{ id: string }>('SELECT id FROM agent_grants WHERE code_hash = $1', [
          hashOf(code),
        ]);
        return { id: rows[0]!.id, code, tokens };
      };
      const refusing = async (type: string, work: () => Promise<void>): Promise<void> => {
        await db.query(
          `CREATE FUNCTION refuse_agent_events() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`,
        );
        await db.query(
          `CREATE TRIGGER refuse_agent_events BEFORE INSERT ON domain_events FOR EACH ROW
           WHEN (NEW.type = '${type}') EXECUTE FUNCTION refuse_agent_events()`,
        );
        try {
          await work();
        } finally {
          await db.query('DROP TRIGGER refuse_agent_events ON domain_events');
          await db.query('DROP FUNCTION refuse_agent_events()');
        }
      };
      /** Each way an agent ends: the reason recorded, who is named as having done it, and the act. */
      const endings: Array<
        [
          string,
          'user' | 'agent' | 'system',
          (a: Awaited<ReturnType<typeof connect>>, who: Account) => Promise<unknown>,
        ]
      > = [
        [
          'holder',
          'user',
          (a, who) => as(who.session, http().delete(`/api/connected-agents/${a.id}`)).expect(200),
        ],
        [
          'agent',
          'agent',
          (a) =>
            form('/api/oauth/revoke', { token: a.tokens.refresh_token, client_id: clientId }).expect(200),
        ],
        ['code_reused', 'system', (a) => redeem(a.code).expect(400)],
        [
          'token_reused',
          'system',
          async (a) => {
            const refresh = refreshWith(clientId);
            const second = (await refresh(a.tokens.refresh_token).expect(200)).body as TokenBody;
            await refresh(second.refresh_token).expect(200);
            await refresh(a.tokens.refresh_token).expect(400);
          },
        ],
        [
          'expired',
          'system',
          async (a) => {
            await db.query(
              `UPDATE agent_tokens SET expires_at = now() - interval '1 second' WHERE grant_id = $1`,
              [a.id],
            );
            await sweepAgentSignIn(app.get(DataSource).manager);
          },
        ],
      ];

      it('names it connected once its code is redeemed, never when only approved, with exactly its four keys and no secret', async () => {
        const lea = await insertAccount(db, 'raw-recorded', SECRET_KEY);
        const code = await codeFor(lea);
        expect(await recorded(lea)).toEqual([]);
        await redeem(code, { redirect_uri: `${callback}x` }).expect(400);
        expect(await recorded(lea)).toEqual([]);

        const tokens = (await redeem(code).expect(200)).body as TokenBody;
        const [event, ...more] = await recorded(lea);
        expect(more).toEqual([]);
        expect(event).toEqual({
          type: 'agent.connected',
          org_id: lea.personalOrg,
          actor_user_id: lea.id,
          actor_type: 'user',
          subject_type: 'agent',
          subject_id: expect.any(String),
          payload: { name: 'Raw agent', user_id: lea.id, client_id: clientId, scopes: BUILD },
        });
        for (const secret of [code, tokens.access_token, tokens.refresh_token]) {
          expect(JSON.stringify(event)).not.toContain(secret.slice(0, 12));
          expect(JSON.stringify(event)).not.toContain(hashOf(secret));
        }
      });

      it.each(endings)(
        'names it disconnected once, for the reason %s, done by the %s',
        async (reason, actor, end) => {
          const mia = await insertAccount(db, `raw-${reason}`, SECRET_KEY);
          const agent = await connect(mia);
          await end(agent, mia);
          await mcpWith(agent.tokens.access_token).expect(401);
          expect((await recorded(mia)).slice(1)).toEqual([
            {
              type: 'agent.disconnected',
              org_id: mia.personalOrg,
              actor_user_id: actor === 'system' ? null : mia.id,
              actor_type: actor,
              subject_type: 'agent',
              subject_id: agent.id,
              payload: { name: 'Raw agent', user_id: mia.id, client_id: clientId, reason },
            },
          ]);
        },
      );

      it.each(endings)(
        'ends it for the reason %s though its record is refused',
        async (reason, _actor, end) => {
          const ned = await insertAccount(db, `raw-lost-${reason}`, SECRET_KEY);
          const agent = await connect(ned);
          await refusing('agent.disconnected', async () => {
            await end(agent, ned);
          });
          await mcpWith(agent.tokens.access_token).expect(401);
          expect(await grantsOf(ned.id)).toBe(0);
          expect((await recorded(ned)).map((e) => e.type)).toEqual(['agent.connected']);
        },
      );

      it('connects none whose record is refused, and leaves its code good', async () => {
        const oda = await insertAccount(db, 'raw-strict', SECRET_KEY);
        const code = await codeFor(oda);
        await refusing('agent.connected', async () => {
          await redeem(code).expect(500);
        });
        expect(await recorded(oda)).toEqual([]);
        await redeem(code).expect(200);
        expect(await recorded(oda)).toHaveLength(1);
      });

      it('names nothing of an approval swept or ended before its code was redeemed, and names an agent with no name as such', async () => {
        const pam = await insertAccount(db, 'raw-unredeemed', SECRET_KEY);
        await codeFor(pam);
        await db.query(
          `UPDATE agent_grants SET code_expires_at = now() - interval '1 second' WHERE user_id = $1`,
          [pam.id],
        );
        await sweepAgentSignIn(app.get(DataSource).manager);
        expect(await grantsOf(pam.id)).toBe(0);
        expect(await recorded(pam)).toEqual([]);

        const nameless = (await register([callback], { client_name: undefined }).expect(201)).body
          .client_id as string;
        await redeem(await codeFor(pam, { client_id: nameless }), { client_id: nameless }).expect(200);
        expect((await recorded(pam)).map((e) => e.payload)).toEqual([
          { name: null, user_id: pam.id, client_id: nameless, scopes: BUILD },
        ]);
      });
    });
  });
});

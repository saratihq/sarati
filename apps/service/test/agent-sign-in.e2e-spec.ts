import { createHash, randomBytes } from 'node:crypto';

import {
  Client as McpClient,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { addMember, insertAccount, sessionFor, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { callAs, startSignIn, TestAgent, toolsOf } from './support/mcp-agent';
import { toolDoc } from './support/tool-workflow';
import { freePort } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'agent-sign-in-e2e-secret-key-for-hs256-sessions';
const FRONTEND = 'http://127.0.0.1:3998';
const BUILD = ['workflow:read', 'workflow:write', 'run:dry'];
const INVOKE = ['workflow:invoke'];
const ELEVEN_MINUTES_MS = 11 * 60_000;

const challengeOf = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');

describe('agent sign-in (e2e, isolated DB, real MCP SDK OAuth client)', () => {
  let app: INestApplication;
  let db: Client;
  let base: string;
  let mcp: string;
  let callback: string;
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (token: string, r: request.Test): request.Test => r.set('Authorization', `Bearer ${token}`);
  const form = (path: string, fields: Record<string, string>): request.Test =>
    http().post(path).type('form').send(fields);

  /** Follows the SDK's authorization URL as the person's browser would: to the consent page, or wherever it is sent. */
  const authorize = async (url: URL | string): Promise<URL> => {
    const res = await fetch(url, { redirect: 'manual' });
    expect(res.status).toBe(302);
    return new URL(res.headers.get('location')!);
  };
  const handleOf = (consent: URL): string => {
    expect(`${consent.origin}${consent.pathname}`).toBe(`${FRONTEND}/oauth/authorize`);
    return consent.searchParams.get('request')!;
  };
  const approve = (session: string, handle: string, scopes: string[], orgId: string): request.Test =>
    as(session, http().post(`/api/oauth/requests/${handle}/approve`)).send({ scopes, org_id: orgId });

  /** Signs `agent` in as `who` through the SDK, approving `scopes` in `orgId`; the authorization response it was sent. */
  const signIn = async (
    agent: TestAgent,
    who: Account,
    scopes: string[],
    orgId = who.personalOrg,
  ): Promise<URL> => {
    const transport = await startSignIn(mcp, agent);
    const approved = await approve(
      who.session,
      handleOf(await authorize(agent.authorizationUrl!)),
      scopes,
      orgId,
    ).expect(200);
    const answer = new URL(approved.body.redirect_to as string);
    await transport.finishAuth(answer.searchParams);
    return answer;
  };
  const register = (redirectUris: string[], extra: Record<string, unknown> = {}): request.Test =>
    http()
      .post('/api/oauth/register')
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
  const mcpWith = (token: string): request.Test =>
    as(token, http().post('/mcp'))
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

  beforeAll(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    mcp = `${base}/mcp`;
    callback = `http://127.0.0.1:${await freePort()}/callback`;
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
    await app.listen(port, '127.0.0.1');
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
          a.personal,
        ]),
      ).toEqual([
        ['Tools agent', INVOKE, true],
        ['Build agent', BUILD, true],
      ]);
    });

    it('refreshes an expired access token through the SDK, rotating the refresh token; reusing the old one disconnects the agent', async () => {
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

      const clientId = agent.clientInformation()!.client_id;
      const reused = await form('/api/oauth/token', {
        grant_type: 'refresh_token',
        refresh_token: first.refresh_token!,
        client_id: clientId,
        resource: mcp,
      }).expect(400);
      expect(reused.body.error).toBe('invalid_grant');
      expect(await grantsOf(bo.id)).toBe(0);
      await mcpWith(second.access_token).expect(401);
      await expect(toolsOf(mcp, agent)).rejects.toBeInstanceOf(UnauthorizedError);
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
        who.personalOrg,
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

    it('approves only from a session confirmed in the last 10 minutes, never with a key, and only in a workspace the person belongs to', async () => {
      const fay = await insertAccount(db, 'raw-reverify', SECRET_KEY);
      const handle = handleOf(await authorize(authorizationUrl(params())));
      const stale = await sessionFor(db, fay.id, SECRET_KEY, { verifiedAgoMs: ELEVEN_MINUTES_MS });
      expect((await approve(stale, handle, BUILD, fay.personalOrg).expect(403)).body.code).toBe(
        'reauth_required',
      );
      const key = await insertApiKey(db, fay.id, fay.personalOrg);
      expect((await approve(key, handle, BUILD, fay.personalOrg).expect(403)).body.code).toBe(
        'session_required',
      );
      const stranger = await insertAccount(db, 'raw-stranger', SECRET_KEY);
      await approve(fay.session, handle, BUILD, stranger.personalOrg).expect(403);
      expect(
        (await approve(fay.session, handle, ['key:manage'], fay.personalOrg).expect(400)).body.detail,
      ).toMatch(/cannot be granted/);
      expect(await grantsOf(fay.id)).toBe(0);

      const view = await as(fay.session, http().get(`/api/oauth/requests/${handle}`)).expect(200);
      expect(view.body).toMatchObject({
        client_name: 'Raw agent',
        client_id: clientId,
        redirect_host: '127.0.0.1',
      });
      await approve(fay.session, handle, BUILD, fay.personalOrg).expect(200);
      expect((await approve(fay.session, handle, BUILD, fay.personalOrg).expect(404)).body.code).toBe(
        'request_ended',
      );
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

    it('ends an agent with its workspace membership, its workspace and its account', async () => {
      const hal = await insertAccount(db, 'raw-leave', SECRET_KEY);
      const team = (await app.get(OrgManagementService).createOrg(hal.id, 'Team')).id;
      const ivy = await insertAccount(db, 'raw-member', SECRET_KEY);
      await addMember(db, team, ivy.id, 'member');
      const tokenIn = async (who: Account, orgId: string): Promise<string> => {
        const approved = await approve(
          who.session,
          handleOf(await authorize(authorizationUrl(params()))),
          BUILD,
          orgId,
        ).expect(200);
        const code = new URL(approved.body.redirect_to as string).searchParams.get('code')!;
        return (await redeem(code).expect(200)).body.access_token as string;
      };
      const teamAccess = await tokenIn(ivy, team);
      const personalAccess = await tokenIn(ivy, ivy.personalOrg);
      const ownerAccess = await tokenIn(hal, team);
      const listed = await as(ivy.session, http().get('/api/connected-agents')).expect(200);
      const places = (listed.body.connected_agents as Array<{ org_name: string; personal: boolean }>).map(
        (a) => [a.org_name, a.personal],
      );
      expect(places).toHaveLength(2);
      expect(places).toContainEqual(['Team', false]);
      expect(places).toContainEqual([expect.any(String), true]);

      await as(ivy.session, http().delete(`/api/orgs/${team}/members/${ivy.id}`)).expect(200);
      await mcpWith(teamAccess).expect(401);
      await mcpWith(personalAccess).expect(200);
      await mcpWith(ownerAccess).expect(200);

      await as(hal.session, http().delete(`/api/orgs/${team}`)).expect(200);
      await mcpWith(ownerAccess).expect(401);

      await as(ivy.session, http().post('/api/account/deletion'))
        .send({ confirm_email: ivy.email })
        .expect(202);
      await mcpWith(personalAccess).expect(401);
      expect(await grantsOf(ivy.id)).toBe(0);
      expect(await grantsOf(hal.id)).toBe(0);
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

      const from = '203.0.113.20';
      for (let i = 0; i < 20; i++) await register([callback]).set('X-Forwarded-For', from).expect(201);
      await register([callback]).set('X-Forwarded-For', from).expect(429);
      await register([callback]).set('X-Forwarded-For', '203.0.113.21').expect(201);
    });
  });
});

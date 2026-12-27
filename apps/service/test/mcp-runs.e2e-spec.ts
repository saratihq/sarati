import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client as PgClient } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { sessionFor } from './support/accounts';
import { configureApp } from '../src/bootstrap';
import { fernetEncrypt } from '../src/common/crypto/fernet';
import { seedDefaultEnvironments } from '../src/environments/default-environments';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const SECRET = 'mcp-runs-session-secret';

/** Secrets seeded into the connection store; NONE may ever appear in a tool result. */
const BYO_CLIENT_SECRET = 'byo-client-secret-must-never-ship';
const BYO_ACCESS_TOKEN = 'byo-access-token-must-never-ship';
const TOKEN_CREDENTIAL = 'raw-token-must-never-ship';
const MANAGED_ACCOUNT_ID = 'ca_managed_account_must_never_ship';

/** A one-node workflow whose only output is `marker` — a stand-in for a verbatim provider payload. */
function markerIr(name: string, marker: string): Record<string, unknown> {
  return {
    version: '1.0',
    name,
    description: '',
    nodes: [
      {
        id: 'announce',
        name: 'Announce',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts: [marker], separator: '' },
        position: { x: 0, y: 0 },
        metadata: {},
      },
    ],
    edges: [],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

/** Parks on `orchestr:wait_for_event` so the run shows up on the approvals inbox. */
function approvalIr(topic: string): Record<string, unknown> {
  return {
    version: '1.0',
    name: 'mcp approval flow',
    description: '',
    nodes: [
      {
        id: 'approval',
        name: 'Approval',
        node_type: 'orchestr:wait_for_event',
        type_version: 1,
        parameters: { topic, timeout_ms: 20_000 },
        position: { x: 0, y: 0 },
        metadata: {},
      },
    ],
    edges: [],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

/**
 * `orchestr_get_run` + `orchestr_list_connections` through the real MCP client, with BOTH
 * credential kinds live: `ork_` keys and signed-in sessions, so the api-key narrowing is provable against
 * the session behaviour it must not regress.
 */
describe('Platform MCP: runs + connections (e2e, real client, isolated DB)', () => {
  let app: INestApplication;
  let db: PgClient;
  let baseUrl: string;
  let secretBefore: string | undefined;

  const userA = randomUUID();
  const userB = randomUUID();
  const personalA = randomUUID();
  const personalB = randomUUID();
  const orgId = randomUUID();

  const keyA = 'ork_agent_key_aaaaaaaaaaaaaaaaaaaaaa';
  const readOnlyKey = 'ork_read_key_bbbbbbbbbbbbbbbbbbbbbbb';
  /** Owner A's key of their personal workspace, where a key reads its holder's runs whole. */
  const homeKey = 'ork_home_key_ccccccccccccccccccccccc';
  const hash = (k: string): string => createHash('sha256').update(k, 'utf8').digest('hex');

  const connManaged = randomUUID();
  const connByo = randomUUID();
  const connToken = randomUUID();
  const connCluster = randomUUID();
  const connOfB = randomUUID();

  const markerA = `PAYLOAD-A-${randomUUID()}`;
  const markerB = `PAYLOAD-B-${randomUUID()}`;
  const runIdA = 'mcp-run-a';
  const runIdB = 'mcp-run-b';
  const refA = (): string => `${userA}:${runIdA}`;
  const refB = (): string => `${userB}:${runIdB}`;
  const homeRef = `${userA}:mcp-run-home`;

  let sessionA = '';
  let sessionB = '';
  let workflowId = '';
  let homeWorkflowId = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const asSessionA = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${sessionA}`);
  const asSessionB = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${sessionB}`);

  async function connect(key: string): Promise<Client> {
    const client = new Client({ name: 'orchestr-e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    return client;
  }

  /** One tool call on a fresh connection — v1 keeps no per-connection state, so this is the honest shape. */
  async function call(key: string, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const client = await connect(key);
    try {
      return await client.callTool({ name, arguments: args });
    } finally {
      await client.close();
    }
  }

  const textOf = (result: CallToolResult): string =>
    (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('\n');

  async function seedUsers(): Promise<void> {
    await db.query(
      `INSERT INTO users (id, email, name, clerk_user_id, created_at, updated_at)
       VALUES ($1, 'owner-a@mcp.local', 'Owner A', NULL, now(), now()),
              ($2, 'member-b@mcp.local', 'Member B', NULL, now(), now())`,
      [userA, userB],
    );
    await insertPersonalOrgs(
      db,
      { id: personalA, userId: userA, name: 'Owner A' },
      { id: personalB, userId: userB, name: 'Member B' },
    );
    await db.query(
      `INSERT INTO organizations (id, name, is_personal, created_at, updated_at)
       VALUES ($1, 'MCP Runs Workspace', false, now(), now())`,
      [orgId],
    );
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'owner', now()),
              (gen_random_uuid(), $1, $3, 'member', now())`,
      [orgId, userA, userB],
    );
    await seedDefaultEnvironments(db, orgId);
    await db.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'agent', $3, $4, $5::json, now()),
              (gen_random_uuid(), $1, $2, 'wf-read', $6, $7, $8::json, now()),
              (gen_random_uuid(), $1, $9, 'home', $10, $11, '["workflow:read","connection:read"]', now())`,
      [
        userA,
        orgId,
        hash(keyA),
        keyA.slice(0, 12),
        JSON.stringify(['workflow:view', 'connection:list']),
        hash(readOnlyKey),
        readOnlyKey.slice(0, 12),
        JSON.stringify(['workflow:view']),
        personalA,
        hash(homeKey),
        homeKey.slice(0, 12),
      ],
    );
  }

  async function seedConnections(): Promise<void> {
    const enc = (plaintext: string): string => fernetEncrypt(TEST_FERNET_KEY, plaintext);
    const byoClient = JSON.stringify({
      clientId: 'gitlab-client-id',
      clientSecret: BYO_CLIENT_SECRET,
      authUrl: 'https://gitlab.example.com/oauth/authorize',
      tokenUrl: 'https://gitlab.example.com/oauth/token',
      scopes: ['api'],
      usePkce: true,
    });
    await db.query(
      `INSERT INTO connections (id, user_id, provider, display_name, auth_type, credential, oauth_client,
                                created_at, status, org_id, environment)
       VALUES ($1, $6, 'slack', 'Owner A slack', 'managed', $2, NULL, now(), 'active', NULL, NULL),
              ($3, $6, 'gitlab', NULL, 'oauth2', $4, $5, now() - interval '1 minute', 'active', NULL, NULL),
              ($7, $6, 'My Custom App', 'owner-a@mcp.local', 'token', $8, NULL, now() - interval '2 minutes', 'failed', NULL, NULL)`,
      [
        connManaged,
        enc(JSON.stringify({ connected_account_id: MANAGED_ACCOUNT_ID })),
        connByo,
        enc(JSON.stringify({ access_token: BYO_ACCESS_TOKEN })),
        enc(byoClient),
        userA,
        connToken,
        enc(JSON.stringify(TOKEN_CREDENTIAL)),
      ],
    );
    // Excluded from the personal surface: an org CLUSTER row of A's, and a row of another member's.
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id, environment)
       VALUES ($1, $2, 'notion', 'managed', 'enc', now(), 'active', $3, 'prod'),
              ($4, $5, 'linear', 'managed', 'enc', now(), 'active', NULL, NULL)`,
      [connCluster, userA, orgId, connOfB, userB],
    );
  }

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new PgClient({ connectionString: e2eUrl });
    await db.connect();
    await seedUsers();
    await seedConnections();

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.FERNET_KEY = TEST_FERNET_KEY;
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    secretBefore = process.env.SECRET_KEY;
    process.env.SECRET_KEY = SECRET;
    sessionA = await sessionFor(db, userA, SECRET);
    sessionB = await sessionFor(db, userB, SECRET);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

    // One completed run per member, both against a workflow in the SHARED org.
    const deployed = await asSessionB(
      http()
        .post('/api/deploy')
        .set('X-Org-Id', orgId)
        .send({ workflow_json: markerIr('mcp run workflow', markerB) }),
    ).expect(201);
    workflowId = deployed.body.workflow_id as string;

    await asSessionB(
      http()
        .post('/api/runs/from-ir')
        .set('X-Org-Id', orgId)
        .send({
          workflow_ir: markerIr('mcp run workflow', markerB),
          workflow_id: workflowId,
          run_id: runIdB,
        }),
    ).expect(201);
    await asSessionA(
      http()
        .post('/api/runs/from-ir')
        .set('X-Org-Id', orgId)
        .send({
          workflow_ir: markerIr('mcp run workflow', markerA),
          workflow_id: workflowId,
          run_id: runIdA,
        }),
    ).expect(201);
    const atHome = (r: request.Test): request.Test => asSessionA(r.set('X-Org-Id', personalA));
    const workflow_ir = markerIr('mcp run workflow', markerA);
    homeWorkflowId = (
      await atHome(http().post('/api/deploy').send({ workflow_json: workflow_ir })).expect(201)
    ).body.workflow_id as string;
    await atHome(
      http()
        .post('/api/runs/from-ir')
        .send({ workflow_ir, workflow_id: homeWorkflowId, run_id: 'mcp-run-home' }),
    ).expect(201);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    if (secretBefore === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = secretBefore;
  });

  // ── The finding: org-wide run reach is a SESSION property, never a token's ──

  it("an api_key cannot read another org member's run, over MCP or over REST", async () => {
    const result = await call(keyA, 'orchestr_get_run', { run_id: refB() });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/not found/i);
    expect(textOf(result)).not.toContain(markerB);

    // The same refusal on the REST route the same token bears — the narrowing is in the read
    // path, not in the MCP layer a token walks around.
    const rest = await http()
      .get(`/api/runs/${encodeURIComponent(refB())}`)
      .set('Authorization', `Bearer ${keyA}`)
      .expect(200);
    expect(rest.body.status).toBe('not_found');
    expect(rest.body.steps ?? []).toEqual([]);
    expect(JSON.stringify(rest.body)).not.toContain(markerB);
  });

  it("the same run IS readable by its owner's session AND by another member's session (inbox intact)", async () => {
    const owner = await asSessionB(
      http()
        .get(`/api/runs/${encodeURIComponent(refB())}`)
        .set('X-Org-Id', orgId),
    ).expect(200);
    expect(owner.body.status).toBe('completed');

    // Org-wide session reach — the human approvals inbox — must not have been narrowed.
    const otherMember = await asSessionA(
      http()
        .get(`/api/runs/${encodeURIComponent(refB())}`)
        .set('X-Org-Id', orgId),
    ).expect(200);
    expect(otherMember.body.status).toBe('completed');
    expect((otherMember.body.steps as unknown[]).length).toBe(1);
  });

  it("the runs list holds another member's run for a session and never for a key", async () => {
    const listed = async (r: request.Test): Promise<string[]> =>
      ((await r.expect(200)).body.runs as Array<{ id: string }>).map((run) => run.id);
    const ofWorkflow = () => http().get(`/api/runs?workflow_id=${workflowId}`);

    const session = await listed(asSessionA(ofWorkflow().set('X-Org-Id', orgId)));
    expect(session).toEqual(expect.arrayContaining([`${userA}:${runIdA}`, `${userB}:${runIdB}`]));
    const via = (key: string, r: request.Test): Promise<string[]> =>
      listed(r.set('Authorization', `Bearer ${key}`));
    // The shared workspace's key: people signed in started both runs, so neither is its to see.
    for (const list of [ofWorkflow(), http().get('/api/runs')]) expect(await via(keyA, list)).toEqual([]);
    expect(await via(homeKey, ofWorkflow())).toEqual([]);
    expect(await via(homeKey, http().get('/api/runs'))).toEqual([homeRef]);
  });

  it('an api_key reads its OWN run in full', async () => {
    const result = await call(homeKey, 'orchestr_get_run', { run_id: homeRef, include_step_outputs: true });
    expect(result.isError).toBeFalsy();
    const run = result.structuredContent as Record<string, unknown>;
    expect(run).toMatchObject({ run_id: homeRef, status: 'completed', failed_node_id: null });
    expect((run.steps as Array<Record<string, unknown>>)[0]).toMatchObject({
      node_id: 'announce',
      status: 'completed',
      output: markerA,
    });
  });

  it('the approvals inbox is org-wide for a session and closed to a key of the workspace', async () => {
    const topic = 'approve';
    const parked = asSessionB(
      http()
        .post('/api/runs/from-ir')
        .set('X-Org-Id', orgId)
        .send({ workflow_ir: approvalIr(topic), workflow_id: workflowId, run_id: 'mcp-parked' }),
    ).then((r) => r);

    let seenByA: Record<string, unknown> | undefined;
    for (let i = 0; i < 100 && !seenByA; i++) {
      const res = await asSessionA(http().get('/api/runs/waiting').set('X-Org-Id', orgId)).expect(200);
      seenByA = (res.body.runs as Array<Record<string, unknown>>).find((r) => r.run_id === 'mcp-parked');
      if (!seenByA) await new Promise((r) => setTimeout(r, 50));
    }
    expect(seenByA).toBeDefined();

    // The same org, the same user, a bearer credential: refused, so B's parked run and B's email stay invisible.
    const viaKey = await http().get('/api/runs/waiting').set('Authorization', `Bearer ${keyA}`).expect(403);
    expect(viaKey.body.code).toBe('closed_to_team_keys');
    expect(JSON.stringify(viaKey.body)).not.toMatch(/mcp-parked|member-b@mcp\.local/);

    // A session member resumes another member's run, and the decision is attributed to the approver.
    const ref = encodeURIComponent(seenByA!.id as string);
    await asSessionA(
      http()
        .post(`/api/runs/${ref}/events`)
        .set('X-Org-Id', orgId)
        .send({ topic, payload: { decision: 'approved' } }),
    ).expect(200);
    expect((await parked).status).toBe(201);

    const detail = await asSessionA(http().get(`/api/runs/${ref}`).set('X-Org-Id', orgId)).expect(200);
    expect(detail.body.decided_by?.id).toBe(userA);
    expect(detail.body.decided_at).toBeTruthy();
  }, 40_000);

  it('each approval names the member who answered it: to anyone signed in, and over MCP to a key of its holder’s own workspace', async () => {
    const both = { ...approvalIr('legal'), nodes: [] as unknown[] };
    both.nodes = ['legal', 'finance'].map((topic, i) => ({
      ...(approvalIr(topic).nodes as Array<Record<string, unknown>>)[0],
      id: topic,
      name: topic,
      position: { x: 0, y: i * 120 },
    }));
    type As = (r: request.Test) => request.Test;
    const answered = async (org: string, workflow_id: string, run_id: string, by: Record<string, As>) => {
      const run = asSessionA(
        http()
          .post('/api/runs/from-ir')
          .set('X-Org-Id', org)
          .send({ workflow_ir: both, workflow_id, run_id }),
      ).then((r) => r);
      for (let i = 0; i < 100; i++) {
        const res = await by.legal!(http().get('/api/runs/waiting').set('X-Org-Id', org)).expect(200);
        if ((res.body.runs as Array<{ run_id: string }>).filter((r) => r.run_id === run_id).length === 2)
          break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const ref = encodeURIComponent(`${userA}:${run_id}`);
      for (const [topic, as] of Object.entries(by)) {
        await as(
          http().post(`/api/runs/${ref}/events`).set('X-Org-Id', org).send({ topic, payload: { topic } }),
        ).expect(200);
      }
      expect((await run).status).toBe(201);
    };
    const deciders = (of: unknown): Record<string, unknown> =>
      Object.fromEntries(
        (of as { steps: Array<Record<string, unknown>> }).steps.map((step) => {
          expect(step.decided_at).toEqual(expect.any(String));
          return [step.step_key, step.decided_by];
        }),
      );
    const ownerA = { id: userA, name: 'Owner A', email: 'owner-a@mcp.local' };
    const memberB = { id: userB, name: 'Member B', email: 'member-b@mcp.local' };

    await answered(orgId, workflowId, 'mcp-two', { legal: asSessionB, finance: asSessionA });
    const ref = encodeURIComponent(`${userA}:mcp-two`);
    const read = await asSessionB(http().get(`/api/runs/${ref}`).set('X-Org-Id', orgId)).expect(200);
    expect(deciders(read.body)).toMatchObject({ legal: memberB, finance: ownerA });

    await answered(personalA, homeWorkflowId, 'mcp-two-home', { legal: asSessionA, finance: asSessionA });
    const result = await call(homeKey, 'orchestr_get_run', { run_id: `${userA}:mcp-two-home` });
    expect(result.isError).toBeFalsy();
    expect(deciders(result.structuredContent)).toMatchObject({ legal: ownerA, finance: ownerA });
  }, 40_000);

  it('tells a step a cancel stopped from one that failed, and names none as failed', async () => {
    const run_id = 'mcp-cancelled';
    const asked = asSessionA(
      http()
        .post('/api/runs/from-ir')
        .set('X-Org-Id', personalA)
        .send({ workflow_ir: approvalIr('sign'), workflow_id: homeWorkflowId, run_id }),
    ).then((r) => r);
    const read = async (): Promise<Record<string, unknown>> => {
      const result = await call(homeKey, 'orchestr_get_run', { run_id: `${userA}:${run_id}` });
      return (result.structuredContent ?? {}) as Record<string, unknown>;
    };
    for (let i = 0; i < 100 && (await read()).status !== 'waiting'; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await read()).toMatchObject({ status: 'waiting', steps: [{ cancelled: false }] });

    const ref = encodeURIComponent(`${userA}:${run_id}`);
    await asSessionA(http().post(`/api/runs/${ref}/cancel`).set('X-Org-Id', personalA)).expect(200);
    expect((await asked).body).toMatchObject({ code: 'run_cancelled', failed_node_id: null });
    expect(await read()).toMatchObject({
      status: 'cancelled',
      failed_node_id: null,
      steps: [{ status: 'error', cancelled: true, error: 'Cancelled before it finished' }],
    });
  }, 40_000);

  it('says what a waiting run waits for: a Wait step its own clock, an approval a person', async () => {
    const raw = (runId: string, node: Record<string, unknown>): Promise<request.Response> =>
      asSessionA(
        http()
          .post('/api/runs')
          .set('X-Org-Id', personalA)
          .send({ plan: { id: `plan-${runId}`, nodes: [node] }, run_id: runId }),
      ).then((r) => r);
    const getRun = async (runId: string): Promise<Record<string, unknown>> => {
      const result = await call(homeKey, 'orchestr_get_run', { run_id: `${userA}:${runId}` });
      expect(result.isError).toBeFalsy();
      return result.structuredContent as Record<string, unknown>;
    };
    const parked = async (runId: string): Promise<Record<string, unknown>> => {
      for (let i = 0; i < 100; i++) {
        const run = await getRun(runId);
        if (run.status === 'waiting') return run;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`run ${runId} never parked`);
    };
    const dueAt = async (runId: string): Promise<string> => {
      const res = await db.query(
        `SELECT waiting_timeout_at FROM runtime_runs WHERE run_id = $1 AND user_id = $2`,
        [runId, userA],
      );
      return (res.rows[0] as { waiting_timeout_at: Date }).waiting_timeout_at.toISOString();
    };

    const sleeper = raw('mcp-sleeper', { kind: 'delay', id: 'pause', ms: 60_001 });
    const asker = raw('mcp-asker', { kind: 'waitForEvent', id: 'ask', topic: 'go', timeoutMs: 20_000 });

    expect((await parked('mcp-sleeper')).waiting).toEqual({
      kind: 'timer',
      until: await dueAt('mcp-sleeper'),
    });
    const asking = await parked('mcp-asker');
    expect(asking.waiting).toEqual({ kind: 'event', until: await dueAt('mcp-asker') });
    expect(asking.steps).toEqual([
      expect.objectContaining({
        step_key: 'ask',
        waiting: { kind: 'event', until: await dueAt('mcp-asker') },
      }),
    ]);
    expect((await getRun('mcp-run-home')).waiting).toBeNull();

    const claim = (by: string | null) =>
      db.query(
        `UPDATE runtime_run_steps s SET claimed_at = CASE WHEN $2::uuid IS NULL THEN NULL ELSE now() END, claimed_by = $2
           FROM runtime_runs r WHERE r.id = s.run_id AND r.run_id = 'mcp-asker' AND r.user_id = $1`,
        [userA, by],
      );
    await claim(userA);
    const decided = await getRun('mcp-asker');
    const onItsWay = {
      kind: 'decided',
      until: await dueAt('mcp-asker'),
      decided_by: expect.objectContaining({ id: userA }),
    };
    expect(decided.waiting).toEqual(onItsWay);
    expect(decided.steps).toEqual([expect.objectContaining({ step_key: 'ask', waiting: onItsWay })]);
    await claim(null);

    await asSessionA(
      http()
        .post(`/api/runs/${encodeURIComponent(`${userA}:mcp-asker`)}/events`)
        .set('X-Org-Id', personalA)
        .send({ topic: 'go', payload: { ok: true } }),
    ).expect(200);
    expect((await asker).status).toBe(201);
    expect(await getRun('mcp-asker')).toMatchObject({ status: 'completed', waiting: null });

    expect((await sleeper).status).toBe(201);
    expect(await getRun('mcp-sleeper')).toMatchObject({ status: 'completed', waiting: null });
  }, 90_000);

  // ── include_step_outputs is a read option, not a post-hoc filter ──

  it('include_step_outputs defaults to false and the payloads are ABSENT, not blanked', async () => {
    for (const args of [{ run_id: homeRef }, { run_id: homeRef, include_step_outputs: false }]) {
      const result = await call(homeKey, 'orchestr_get_run', args);
      expect(result.isError).toBeFalsy();
      const run = result.structuredContent as Record<string, unknown>;
      const step = (run.steps as Array<Record<string, unknown>>)[0]!;

      expect(run.step_outputs_included).toBe(false);
      expect('outputs' in run).toBe(false);
      expect('output' in step).toBe(false);
      expect('output_preview' in step).toBe(false);
      // Nothing of the payload survives anywhere in the serialized result — not in a preview either.
      expect(JSON.stringify(result)).not.toContain(markerA);
      // The log itself is still useful without them.
      expect(step).toMatchObject({ node_id: 'announce', status: 'completed', attempts: 1 });
    }
  });

  it('include_step_outputs: true returns the payloads', async () => {
    const result = await call(homeKey, 'orchestr_get_run', { run_id: homeRef, include_step_outputs: true });
    const run = result.structuredContent as Record<string, unknown>;
    expect(run.step_outputs_included).toBe(true);
    expect(run.outputs).toEqual({ announce: markerA });
    expect(JSON.stringify(result)).toContain(markerA);
  });

  it('gives the variables a run was given, as the REST read does, and null for one that uses none', async () => {
    const ofA = (r: request.Test): request.Test => asSessionA(r.set('X-Org-Id', personalA));
    await ofA(
      http().post('/api/variables').send({ name: 'channel', type: 'text', default_value: '#before' }),
    ).expect(201);
    const runId = 'mcp-with-a-variable';
    const uses = markerIr('mcp run workflow', '{{$vars.channel}}');
    await ofA(
      http()
        .post('/api/runs/from-ir')
        .send({ workflow_ir: uses, workflow_id: homeWorkflowId, run_id: runId }),
    ).expect(201);
    await ofA(http().patch('/api/variables/channel').send({ default_value: '#after' })).expect(200);

    const ref = `${userA}:${runId}`;
    const rest = await ofA(http().get(`/api/runs/${encodeURIComponent(ref)}`)).expect(200);
    expect(rest.body.variables).toEqual({ channel: '#before' });
    const given = await call(homeKey, 'orchestr_get_run', { run_id: ref });
    expect(given.structuredContent).toMatchObject({ variables: { channel: '#before' } });
    const without = await call(homeKey, 'orchestr_get_run', { run_id: homeRef });
    expect(without.structuredContent).toMatchObject({ variables: null });
  });

  it('the runs panel is unchanged: the REST read still carries output + output_preview', async () => {
    const res = await asSessionA(
      http()
        .get(`/api/runs/${encodeURIComponent(refA())}`)
        .set('X-Org-Id', orgId),
    ).expect(200);
    const step = (res.body.steps as Array<Record<string, unknown>>)[0]!;
    expect(step.output).toBe(markerA);
    expect(step.output_preview).toBe(JSON.stringify(markerA));
  });

  // ── orchestr_list_connections: ids and status, never credential material ──

  it('lists only the caller’s own connections as authoring references, with no credential material', async () => {
    const result = await call(homeKey, 'orchestr_list_connections', { limit: 50 });
    expect(result.isError).toBeFalsy();
    const connections = (result.structuredContent as { connections: Array<Record<string, unknown>> })
      .connections;

    expect(connections.map((c) => c.id).sort()).toEqual([connManaged, connByo, connToken].sort());
    expect(connections).toContainEqual({
      id: connManaged,
      provider: 'slack',
      app_slug: 'slack',
      kind: 'managed',
      status: 'active',
    });
    expect(connections).toContainEqual({
      id: connByo,
      provider: 'gitlab',
      app_slug: 'gitlab',
      kind: 'byo',
      status: 'active',
      host: 'gitlab.example.com',
    });
    // A provider that is not an addressable `<app>` slug says so rather than implying an action id.
    expect(connections).toContainEqual({
      id: connToken,
      provider: 'My Custom App',
      app_slug: null,
      kind: 'byo',
      status: 'failed',
    });

    const serialized = JSON.stringify(result);
    for (const secret of [
      BYO_CLIENT_SECRET,
      BYO_ACCESS_TOKEN,
      TOKEN_CREDENTIAL,
      MANAGED_ACCOUNT_ID,
      'gitlab-client-id',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    // Not another member's row, not an org cluster row, and no display name or owner identity.
    expect(serialized).not.toContain(connOfB);
    expect(serialized).not.toContain(connCluster);
    expect(serialized).not.toContain('Owner A slack');
    expect(serialized).not.toContain('owner-a@mcp.local');
  });

  it('tells a team workspace’s key what its person named each account besides, unless that is an email address', async () => {
    const listed = async (key: string): Promise<Record<string, unknown>[]> =>
      (
        (await call(key, 'orchestr_list_connections', { limit: 50 })).structuredContent as {
          connections: Record<string, unknown>[];
        }
      ).connections;
    const labels: Record<string, string> = { [connManaged]: 'Owner A slack' };
    expect(await listed(keyA)).toEqual(
      (await listed(homeKey)).map((c) => ({
        ...c,
        ...(labels[c.id as string] ? { label: labels[c.id as string] } : {}),
      })),
    );
  });

  it('pages with limit + an opaque cursor, and refuses a cursor it did not issue', async () => {
    const first = await call(keyA, 'orchestr_list_connections', { limit: 2 });
    const page1 = first.structuredContent as { connections: Array<{ id: string }>; next_cursor: string };
    expect(page1.connections).toHaveLength(2);
    expect(page1.next_cursor).toEqual(expect.any(String));

    const second = await call(keyA, 'orchestr_list_connections', { limit: 2, cursor: page1.next_cursor });
    const page2 = second.structuredContent as {
      connections: Array<{ id: string }>;
      next_cursor: string | null;
    };
    expect(page2.connections).toHaveLength(1);
    expect(page2.next_cursor).toBeNull();
    expect(page1.connections.map((c) => c.id)).not.toContain(page2.connections[0]!.id);

    const bad = await call(keyA, 'orchestr_list_connections', { cursor: 'not-a-cursor' });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/cursor/i);
  });

  it('`query` filters by app', async () => {
    const result = await call(keyA, 'orchestr_list_connections', { query: 'sla' });
    const { connections } = result.structuredContent as { connections: Array<{ id: string }> };
    expect(connections.map((c) => c.id)).toEqual([connManaged]);
  });

  it('a key without connection:list neither sees nor may call the tool', async () => {
    const client = await connect(readOnlyKey);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('orchestr_get_run');
    expect(tools.map((t) => t.name)).not.toContain('orchestr_list_connections');
    await expect(client.callTool({ name: 'orchestr_list_connections', arguments: {} })).rejects.toThrow();
    await client.close();
  });
});

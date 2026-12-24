import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService } from '../src/connections/connections.service';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { sessionFor } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const node = (
  id: string,
  nodeType: string,
  parameters: Record<string, unknown>,
  x: number,
  metadata: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  name: id,
  node_type: nodeType,
  type_version: 1,
  parameters,
  position: { x, y: 0 },
  metadata,
});

const edge = (id: string, from: string, to: string): Record<string, unknown> => ({
  id,
  source_node_id: from,
  source_port: 0,
  target_node_id: to,
  target_port: 0,
  port_type: 'main',
});

// A webhook into an agent on Claude, then a Slack post: two apps whose slots Production must fill.
function irDoc(extra: Record<string, unknown>[] = []): Record<string, unknown> {
  const tail = extra.map((n, i) => edge(`x${i}`, 'post', n.id as string));
  return {
    version: '1.0',
    name: 'needs accounts',
    description: '',
    nodes: [
      node('trigger', 'orchestr:webhook', {}, 0),
      node(
        'agent',
        'orchestr:agent',
        {
          model: { provider: 'claude', model: 'claude-opus-4-8' },
          system_prompt: 'Sum',
          max_steps: 2,
          input: 'x',
        },
        200,
      ),
      node('post', 'slack.send_channel_message', { channel: 'C1', text: 'x' }, 400),
      ...extra,
    ],
    edges: [edge('e1', 'trigger', 'agent'), edge('e2', 'agent', 'post'), ...tail],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

const SECRET_KEY = 'an-e2e-secret-key-for-readiness-sessions';

/** Readiness answers, without changing anything, the slot refusal Publish would give for the version it would release. */
describe('environment readiness (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;

  const ownerId = randomUUID();
  const memberId = randomUUID();
  const strangerId = randomUUID();
  let owner = '';
  let member = '';
  let readOnlyKey = '';
  let strangerKey = '';
  let orgId = '';
  let productionId = '';
  let ownerPersonalProductionId = '';
  let slackConn = '';
  let claudeConn = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (session: string, r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${session}`).set('X-Org-Id', orgId);
  const readinessOf = (session: string, wf: string, env = productionId): request.Test =>
    as(session, http().get(`/api/workflows/${wf}/environments/${env}/readiness`));
  const publish = (session: string, wf: string): request.Test =>
    as(session, http().post(`/api/workflows/${wf}/publish`).send({}));
  const draft = async (doc: Record<string, unknown>): Promise<string> => {
    const made = await as(owner, http().post('/api/deploy').send({ workflow_json: doc, live: false })).expect(
      201,
    );
    expect(made.body.is_live).toBe(false);
    return made.body.workflow_id as string;
  };
  const assign = (app_: string, connectionId: string): request.Test =>
    as(
      owner,
      http().put(`/api/environments/${productionId}/slots/${app_}`).send({ connection_id: connectionId }),
    );

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    const ownerPersonal = randomUUID();
    const strangerPersonal = randomUUID();
    for (const [id, email] of [
      [ownerId, 'owner@readiness.e2e'],
      [memberId, 'member@readiness.e2e'],
      [strangerId, 'stranger@readiness.e2e'],
    ]) {
      await db.query(
        `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, $2, $2, now(), now())`,
        [id, email],
      );
    }
    await insertPersonalOrgs(
      db,
      { id: ownerPersonal, userId: ownerId, name: 'Owner' },
      { id: strangerPersonal, userId: strangerId, name: 'Stranger' },
    );

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    const connections = app.get(ConnectionsService);
    slackConn = (
      await connections.createToken(ownerId, {
        provider: 'slack',
        credential: { api_key: 'xoxb-e2e' },
        displayName: 'Slack',
      })
    ).id;
    claudeConn = (
      await connections.createToken(ownerId, {
        provider: 'claude',
        credential: { api_key: 'sk-e2e' },
        displayName: 'Claude',
      })
    ).id;

    orgId = (await app.get(OrgManagementService).createOrg(ownerId, 'Acme')).id;
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'member', now())`,
      [orgId, memberId],
    );
    owner = await sessionFor(db, ownerId, SECRET_KEY);
    member = await sessionFor(db, memberId, SECRET_KEY);
    readOnlyKey = await insertApiKey(db, ownerId, ownerPersonal, { scopes: ['workflow:read'] });
    strangerKey = await insertApiKey(db, strangerId, strangerPersonal);

    const envs = await as(owner, http().get('/api/environments')).expect(200);
    productionId = (envs.body.environments as Array<{ id: string; name: string }>).find(
      (e) => e.name === 'production',
    )!.id;
    const personalEnvs = await db.query<{ id: string }>(
      `SELECT id FROM environments WHERE org_id = $1 AND is_prod`,
      [ownerPersonal],
    );
    ownerPersonalProductionId = personalEnvs.rows[0]!.id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it("a draft's readiness under production names its empty slots, and Publish refuses with that very body", async () => {
    const wf = await draft(irDoc());
    const ready = await readinessOf(owner, wf).expect(200);
    expect(ready.body).toMatchObject({
      environment: { id: productionId, name: 'production' },
      version_number: 1,
    });
    expect(ready.body.refusal).toMatchObject({
      code: 'environment_slots_empty',
      environment: 'production',
      apps: ['claude', 'slack'],
      steps: [
        { node_id: 'agent', app: 'claude', reason: 'empty_slot' },
        { node_id: 'post', app: 'slack', reason: 'empty_slot' },
      ],
    });

    const refused = await publish(owner, wf).expect(428);
    expect(ready.body.refusal).toEqual(refused.body);
  });

  it('readiness clears once the owner assigns the slots, and Publish then succeeds', async () => {
    const wf = await draft(irDoc());
    await assign('slack', slackConn).expect(200);
    const half = await readinessOf(owner, wf).expect(200);
    expect(half.body.refusal).toMatchObject({ apps: ['claude'] });

    await assign('claude', claudeConn).expect(200);
    const ready = await readinessOf(owner, wf).expect(200);
    expect(ready.body.refusal).toBeNull();
    await publish(owner, wf).expect(201);
  });

  it("an app trigger's empty slot is in readiness's triggers, as Publish refuses it", async () => {
    const doc = irDoc();
    const watching = {
      ...doc,
      nodes: [
        node('watch', 'gmail.new_email', {}, 0, { trigger: true }),
        ...(doc.nodes as Record<string, unknown>[]).slice(1),
      ],
      edges: [edge('e1', 'watch', 'agent'), edge('e2', 'agent', 'post')],
    };
    const wf = await draft(watching);
    const ready = await readinessOf(owner, wf).expect(200);
    expect(ready.body.refusal).toMatchObject({
      code: 'environment_slots_empty',
      apps: ['gmail'],
      steps: [],
      triggers: [{ node_id: 'watch', app: 'gmail', reason: 'empty_slot' }],
    });
    const refused = await publish(owner, wf).expect(428);
    expect(ready.body.refusal).toEqual(refused.body);
  });

  it("judges the default branch's head, the version Publish releases, not the live one", async () => {
    await assign('slack', slackConn).expect(200);
    await assign('claude', claudeConn).expect(200);
    const wf = await draft(irDoc());
    const v1 = await readinessOf(owner, wf).expect(200);
    expect(v1.body.refusal).toBeNull();
    await publish(owner, wf).expect(201);

    const mail = node('mail', 'gmail.send_email', { to: 'a@b.c', subject: 's', body: 'b' }, 600);
    await as(
      owner,
      http()
        .post(`/api/workflows/${wf}/commit`)
        .send({
          workflow_json: irDoc([mail]),
          commit_message: 'email too',
          base_version_id: v1.body.version_id,
        }),
    ).expect(201);
    const moved = await readinessOf(owner, wf).expect(200);
    expect(moved.body.version_number).toBe(2);
    expect(moved.body.refusal).toMatchObject({ apps: ['gmail'], steps: [{ node_id: 'mail' }] });

    const detail = await as(owner, http().get(`/api/workflows/${wf}`)).expect(200);
    expect(detail.body.live_version).toBe(1);
    const refused = await publish(owner, wf).expect(428);
    expect(moved.body.refusal).toEqual(refused.body);
  });

  it("answers 404 for another workspace's environment, an unknown one, and a workflow the caller can't read", async () => {
    const wf = await draft(irDoc());
    await readinessOf(owner, wf, ownerPersonalProductionId).expect(404);
    await readinessOf(owner, wf, randomUUID()).expect(404);
    await readinessOf(owner, wf, 'not-an-id').expect(404);
    await request(app.getHttpServer())
      .get(`/api/workflows/${wf}/environments/${productionId}/readiness`)
      .set('Authorization', `Bearer ${strangerKey}`)
      .expect(404);
  });

  it('refuses a key without connection:read, naming the scope', async () => {
    const wf = await draft(irDoc());
    const refused = await request(app.getHttpServer())
      .get(`/api/workflows/${wf}/environments/${ownerPersonalProductionId}/readiness`)
      .set('Authorization', `Bearer ${readOnlyKey}`)
      .expect(403);
    expect(refused.body.detail).toBe('This API key is missing the "connection:read" scope.');
  });

  it('a member reads readiness, and Publish still refuses them 403 before any 428, or the 422 of a version that doesn’t compile, which readiness leaves to it', async () => {
    const doc = irDoc([node('mail', 'gmail.send_email', { to: 'a@b.c', subject: 's', body: 'b' }, 600)]);
    const wf = await draft(doc);
    const ready = await readinessOf(member, wf).expect(200);
    expect(ready.body.refusal).toMatchObject({ code: 'environment_slots_empty', apps: ['gmail'] });
    const refused = await publish(member, wf).expect(403);
    expect(refused.body.code).toBe('promote_not_permitted');

    await db.query(
      `UPDATE workflow_versions
          SET workflow_ir = jsonb_set(workflow_ir::jsonb, '{edges}', (workflow_ir::jsonb -> 'edges') || $2::jsonb)::json
        WHERE workflow_id = $1`,
      [wf, JSON.stringify([edge('back', 'mail', 'mail')])],
    );
    expect((await readinessOf(member, wf).expect(200)).body.refusal).toEqual(ready.body.refusal);
    expect((await publish(member, wf).expect(403)).body.code).toBe('promote_not_permitted');
    expect((await publish(owner, wf).expect(422)).body.detail).toMatch(/^Version 1 can't run: .* cycle/);
  });
});

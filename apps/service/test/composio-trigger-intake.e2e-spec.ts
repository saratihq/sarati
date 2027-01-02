import { createHash, createHmac, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { ComposioProvider } from '../src/connections/composio.provider';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService } from '../src/connections/connections.service';
import { listComposioTriggers } from './support/composio-trigger-listing';
import { listenOnLoopback } from './support/listen';
import { seedPlatformKeyEverywhere } from './support/platform-keys';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const WEBHOOK_SECRET = 'whsec_e2e_composio_secret';

/** The fire TARGET: its Composio trigger's activation, held back for want of a github slot, is bound to an instance directly. */
const workflowDoc = (triggerId: string): Record<string, unknown> => ({
  version: '1.0',
  name: `composio intake target ${triggerId}`,
  description: '',
  nodes: [
    {
      id: triggerId,
      name: 'On a commit',
      node_type: 'github.github_commit_event',
      type_version: 1,
      parameters: {},
      position: { x: 0, y: 0 },
      metadata: { trigger: true },
    },
    {
      id: 'say',
      name: 'Say',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts: ['fired: ', '{{trigger.action}}'], separator: '' },
      position: { x: 300, y: 0 },
      metadata: {},
    },
  ],
  edges: [
    {
      id: 'e-trigger-say',
      source_node_id: triggerId,
      source_port: 0,
      target_node_id: 'say',
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});

/** The generic Composio trigger intake; the activation row is seeded, so no live Composio call. */
describe('Composio trigger intake (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  const userId = randomUUID();
  const orgId = randomUUID();
  const keyA = 'ork_e2e_composio_aaaaaaaaaaaaaaaaaaaa';
  const asA = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${keyA}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  let wfId = '';
  const INSTANCE = 'ti_e2e_instance_123';

  const sign = (webhookId: string, ts: string, raw: string): string =>
    'v1,' + createHmac('sha256', WEBHOOK_SECRET).update(`${webhookId}.${ts}.${raw}`).digest('base64');

  // Each delivery needs its OWN `webhook-id` — the intake dedupes on it (migration 022).
  let deliveryCounter = 0;
  const nextId = (): string => `msg_auto_${++deliveryCounter}`;

  const deliver = (raw: string, sig: string, id = nextId()): request.Test => {
    const ts = String(Math.floor(Date.now() / 1000));
    return http()
      .post('/api/hooks/composio')
      .set('Content-Type', 'application/json')
      .set('webhook-id', id)
      .set('webhook-timestamp', ts)
      .set('webhook-signature', sig.startsWith('v1,') ? sig : sign(id, ts, raw))
      .send(raw);
  };

  // Deploy a workflow and bind its trigger's activation to a Composio instance, as a stand-up would.
  const deployBound = async (
    triggerId: string,
    instance: string,
    connectionId: string | null,
  ): Promise<string> => {
    const deployed = await asA(
      http()
        .post('/api/deploy')
        .set('X-Org-Id', orgId)
        .send({ workflow_json: workflowDoc(triggerId) }),
    ).expect(201);
    const workflowId = deployed.body.workflow_id as string;
    const bound = await db.query(
      `UPDATE runtime_trigger_activations
          SET composio_trigger_instance_id = $2, connection_id = $3, connection_owner_user_id = $4
        WHERE workflow_id = $1 AND trigger_node_id = $5 AND kind = 'composio_subscription'`,
      [workflowId, instance, connectionId, userId, triggerId],
    );
    expect(bound.rowCount).toBe(1);
    return workflowId;
  };

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    // A real hashed api key (sha256, matching the auth verifier).
    const keyHash = createHash('sha256').update(keyA, 'utf8').digest('hex');

    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'composio@e2e.local', 'C', now(), now())`,
      [userId],
    );
    await insertPersonalOrgs(db, { id: orgId, userId: userId, name: 'C' });
    await db.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, created_at) VALUES (gen_random_uuid(), $1, $2, 'a', $3, $4, now())`,
      [userId, orgId, keyHash, keyA.slice(0, 12)],
    );

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    // The managed rail's key lives in the store, not the environment.
    await seedPlatformKeyEverywhere(app, 'composio_api_key', 'ck_e2e_fake_key');
    listComposioTriggers(app.get(ComposioProvider), 'github.github_commit_event');
    // The signing secret is the same Composio project's credential, so it is scoped too.
    await seedPlatformKeyEverywhere(app, 'composio_webhook_secret', WEBHOOK_SECRET);

    wfId = await deployBound('ext-node', INSTANCE, null);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  const runCount = async (workflowId = wfId): Promise<number> => {
    const res = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM runtime_runs WHERE workflow_id = $1`,
      [workflowId],
    );
    return Number(res.rows[0]?.n ?? '0');
  };

  /** A delivery's run starts after the 202 (fast ack), so its record is waited for, never read once. */
  const runsCreatedSince = async (before: number, workflowId = wfId): Promise<number> => {
    let created = 0;
    for (let i = 0; i < 40 && created === 0; i++) {
      created = (await runCount(workflowId)) - before;
      if (created === 0) await new Promise((r) => setTimeout(r, 100));
    }
    return created;
  };

  it('a VALID signed delivery fans out to the activation and fires a run', async () => {
    const raw = JSON.stringify({
      type: 'composio.trigger.message',
      metadata: { trigger_id: INSTANCE, trigger_slug: 'GITHUB_COMMIT_EVENT' },
      data: { action: 'push' },
    });
    const res = await deliver(raw, 'auto').expect(202);
    expect(res.body).toMatchObject({ status: 'accepted', fired: 1 });

    expect(await runsCreatedSince(0)).toBe(1);
  });

  /** Delivery is at-least-once by contract, so the intake claims the stable Svix id before firing. */
  it('a REDELIVERED webhook-id is acked as a duplicate and fires exactly once', async () => {
    const before = await runCount();
    const raw = JSON.stringify({
      type: 'composio.trigger.message',
      metadata: { trigger_id: INSTANCE, trigger_slug: 'GITHUB_COMMIT_EVENT' },
      data: { action: 'push' },
    });
    const id = 'msg_redelivered_once';

    const first = await deliver(raw, 'auto', id).expect(202);
    expect(first.body).toMatchObject({ status: 'accepted', fired: 1 });
    expect(first.body.duplicate).toBeUndefined();

    // A retry must still ack successfully (an error only begets more retries) but fire nothing.
    const second = await deliver(raw, 'auto', id).expect(202);
    expect(second.body).toMatchObject({ status: 'accepted', fired: 0, duplicate: true });

    // Exactly ONE new run, not two.
    expect(await runsCreatedSince(before)).toBe(1);
    await new Promise((r) => setTimeout(r, 300)); // let a wrongly-fired second run surface
    expect((await runCount()) - before).toBe(1);
  });

  it('a FORGED signature is rejected 401 and fires nothing', async () => {
    const before = await runCount();
    const raw = JSON.stringify({ metadata: { trigger_id: INSTANCE }, data: {} });
    const ts = String(Math.floor(Date.now() / 1000));
    const forged = 'v1,' + createHmac('sha256', 'wrong-secret').update(`msg_2.${ts}.${raw}`).digest('base64');
    await http()
      .post('/api/hooks/composio')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'msg_2')
      .set('webhook-timestamp', ts)
      .set('webhook-signature', forged)
      .send(raw)
      .expect(401);
    expect(await runCount()).toBe(before);
  });

  it('a valid delivery for an UNKNOWN instance id acks without firing (fired: 0)', async () => {
    const before = await runCount();
    const raw = JSON.stringify({ metadata: { trigger_id: 'ti_does_not_exist' }, data: {} });
    const res = await deliver(raw, 'auto').expect(202);
    expect(res.body).toMatchObject({ status: 'accepted', fired: 0 });
    expect(await runCount()).toBe(before);
  });

  // F5: an unverifiable delivery never fires, whatever rows exist for the instance.
  describe('per-scope signature verification (fails closed)', () => {
    const sign = (secret: string, raw: string, webhookId: string, ts: string): string =>
      'v1,' + createHmac('sha256', secret).update(`${webhookId}.${ts}.${raw}`).digest('base64');

    const deliverSignedWith = (secret: string): request.Test => {
      const raw = JSON.stringify({ metadata: { trigger_id: INSTANCE }, data: { action: 'push' } });
      const id = nextId();
      const ts = String(Math.floor(Date.now() / 1000));
      return http()
        .post('/api/hooks/composio')
        .set('Content-Type', 'application/json')
        .set('webhook-id', id)
        .set('webhook-timestamp', ts)
        .set('webhook-signature', sign(secret, raw, id, ts))
        .send(raw);
    };

    it("accepts a delivery signed with the OWNING scope's secret", async () => {
      const before = await runCount();
      const res = await deliverSignedWith(WEBHOOK_SECRET).expect(202);
      expect(res.body).toMatchObject({ status: 'accepted', fired: 1 });
      expect(await runsCreatedSince(before)).toBe(1);
    });

    it("rejects a delivery signed with a DIFFERENT scope's secret", async () => {
      const before = await runCount();
      await deliverSignedWith('whsec_some_other_tenants_secret').expect(401);
      expect(await runCount()).toBe(before);
    });

    it('rejects an unsigned delivery', async () => {
      const before = await runCount();
      const raw = JSON.stringify({ metadata: { trigger_id: INSTANCE }, data: { action: 'push' } });
      await http()
        .post('/api/hooks/composio')
        .set('Content-Type', 'application/json')
        .set('webhook-id', nextId())
        .send(raw)
        .expect(401);
      expect(await runCount()).toBe(before);
    });

    it('a rejected delivery does not burn its id — the genuine retry still fires', async () => {
      const raw = JSON.stringify({ metadata: { trigger_id: INSTANCE }, data: { action: 'push' } });
      const id = nextId();
      const ts = String(Math.floor(Date.now() / 1000));
      const post = (secret: string): request.Test =>
        http()
          .post('/api/hooks/composio')
          .set('Content-Type', 'application/json')
          .set('webhook-id', id)
          .set('webhook-timestamp', ts)
          .set('webhook-signature', sign(secret, raw, id, ts))
          .send(raw);

      await post('whsec_wrong').expect(401);
      const before = await runCount();
      const ok = await post(WEBHOOK_SECRET).expect(202);
      expect(ok.body).toMatchObject({ fired: 1 });
      expect(await runsCreatedSince(before)).toBe(1);

      // ...and the SAME id a second time is still deduped (migration 022 behaviour intact).
      const dup = await post(WEBHOOK_SECRET).expect(202);
      expect(dup.body).toMatchObject({ fired: 0, duplicate: true });
    });
  });

  // F7: an activation resolving a different account than the delivery names must be skipped, not fired.
  describe('connected-account cross-check (F7)', () => {
    const F7_INSTANCE = 'ti_f7_instance';
    const connId = randomUUID();
    let f7Wf = '';
    let refSpy: jest.SpyInstance;

    beforeAll(async () => {
      // A second live activation, bound to a connection spied to `ca_expected`.
      f7Wf = await deployBound('f7-node', F7_INSTANCE, connId);
      refSpy = jest.spyOn(app.get(ConnectionsService), 'managedRef').mockResolvedValue({
        id: connId,
        authType: 'managed',
        status: 'active',
        connectedAccountId: 'ca_expected',
        keyRevision: 0,
      });
    });

    afterAll(() => refSpy.mockRestore());

    it('SKIPS an activation whose account ≠ the delivery account (fired: 0)', async () => {
      const before = await runCount(f7Wf);
      const raw = JSON.stringify({
        metadata: { trigger_id: F7_INSTANCE, connected_account_id: 'ca_wrong' },
        data: { action: 'push' },
      });
      const res = await deliver(raw, 'auto').expect(202);
      expect(res.body).toMatchObject({ status: 'accepted', fired: 0 });
      expect(await runCount(f7Wf)).toBe(before);
    });

    it('FIRES when the delivery account matches the activation account (fired: 1)', async () => {
      const before = await runCount(f7Wf);
      const raw = JSON.stringify({
        metadata: { trigger_id: F7_INSTANCE, connected_account_id: 'ca_expected' },
        data: { action: 'push' },
      });
      const res = await deliver(raw, 'auto').expect(202);
      expect(res.body).toMatchObject({ status: 'accepted', fired: 1 });
      expect(await runsCreatedSince(before, f7Wf)).toBe(1);
    });

    it("an event the live version can't run says the trigger is failing, since the first of them, until one runs", async () => {
      const event = (): Promise<unknown> =>
        deliver(
          JSON.stringify({
            metadata: { trigger_id: F7_INSTANCE, connected_account_id: 'ca_expected' },
            data: {},
          }),
          'auto',
        ).then((res) => expect(res.status).toBe(202));
      const known = async () =>
        (
          await db.query<{
            last_error: string | null;
            fault: { during: string; cause: string; since: string } | null;
          }>(`SELECT last_error, fault FROM runtime_trigger_activations WHERE workflow_id = $1`, [f7Wf])
        ).rows[0]!;
      const { rows } = await db.query<{ workflow_ir: { edges: object[] } }>(
        `SELECT workflow_ir FROM workflow_versions WHERE workflow_id = $1`,
        [f7Wf],
      );
      const doc = rows[0]!.workflow_ir;
      const write = (edges: object[]): Promise<unknown> =>
        db.query(`UPDATE workflow_versions SET workflow_ir = $2 WHERE workflow_id = $1`, [
          f7Wf,
          JSON.stringify({ ...doc, edges }),
        ]);

      await write([...doc.edges, { ...doc.edges[0], id: 'again', source_node_id: 'say' }]);
      await event();
      const first = await known();
      expect(first.fault).toMatchObject({ during: 'event', cause: 'version' });
      await event();
      expect((await known()).fault!.since).toBe(first.fault!.since);
      const health = await asA(
        http().get(`/api/triggers/activations?workflow_id=${f7Wf}`).set('X-Org-Id', orgId),
      ).expect(200);
      expect((health.body as { activations: unknown[] }).activations).toEqual([
        expect.objectContaining({
          last_error: first.last_error,
          trouble: expect.objectContaining({ kind: expect.any(String) as string, fix: 'version' }) as object,
        }),
      ]);

      await write(doc.edges);
      await event();
      expect(await known()).toEqual({ last_error: null, fault: null });
    });
  });
});

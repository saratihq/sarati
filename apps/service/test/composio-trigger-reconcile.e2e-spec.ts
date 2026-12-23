import { createHash, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { ComposioProvider, ComposioRequestError } from '../src/connections/composio.provider';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService } from '../src/connections/connections.service';
import { ComposioTriggerProvider } from '../src/providers/composio-trigger.provider';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { listComposioTriggers } from './support/composio-trigger-listing';
import { listenOnLoopback } from './support/listen';
import { seedPlatformKeyEverywhere } from './support/platform-keys';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** A manual-trigger workflow: no desired composio activation, so a seeded row converges to a teardown (F2). */
const manualDoc = (name: string): Record<string, unknown> => ({
  version: '1.0',
  name,
  description: '',
  nodes: [
    {
      id: 'trigger',
      name: 'Manual',
      node_type: 'orchestr:trigger',
      type_version: 1,
      parameters: {},
      position: { x: 0, y: 0 },
      metadata: {},
    },
    {
      id: 'say',
      name: 'Say',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts: ['hi'], separator: '' },
      position: { x: 300, y: 0 },
      metadata: {},
    },
  ],
  edges: [
    {
      id: 'e',
      source_node_id: 'trigger',
      source_port: 0,
      target_node_id: 'say',
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});

/** A workflow whose `<app>.<trigger>` node (marked `metadata.trigger`) classifies as `composio_subscription` (F1). */
const composioTriggerDoc = (
  parameters: Record<string, unknown> = { pipeline: 'default' },
): Record<string, unknown> => ({
  version: '1.0',
  name: 'composio-sub target',
  description: '',
  nodes: [
    {
      id: 'sub',
      name: 'On new deal',
      // A non-native, non-SDK, non-gmail `<app>.<trigger>` → the composio_subscription rail.
      node_type: 'acmecrm.new_deal',
      type_version: 1,
      parameters,
      position: { x: 0, y: 0 },
      metadata: { trigger: true },
    },
    {
      id: 'say',
      name: 'Say',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts: ['hi'], separator: '' },
      position: { x: 300, y: 0 },
      metadata: {},
    },
  ],
  edges: [
    {
      id: 'e',
      source_node_id: 'sub',
      source_port: 0,
      target_node_id: 'say',
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});

/** The Composio-subscription reconciler lifecycle; the v3 client is spied, so no live call. */
describe('Composio trigger reconcile lifecycle (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  const userId = randomUUID();
  const orgId = randomUUID();
  const keyA = 'ork_e2e_comporeconcile_aaaaaaaaaaaa';
  const asA = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${keyA}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const reconciler = (): TriggerReconcilerService => app.get(TriggerReconcilerService);

  const deploy = async (doc: Record<string, unknown>): Promise<string> => {
    const res = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: doc }),
    ).expect(201);
    return res.body.workflow_id as string;
  };

  const prodPointer = async (wfId: string): Promise<{ environmentId: string; versionId: string }> => {
    const r = await db.query<{ environment_id: string; version_id: string }>(
      `SELECT environment_id, version_id FROM workflow_env_pointers
        WHERE workflow_id = $1 AND environment_id IS NOT NULL LIMIT 1`,
      [wfId],
    );
    const row = r.rows[0];
    if (!row) throw new Error('deploy did not materialize a production env pointer');
    return { environmentId: row.environment_id, versionId: row.version_id };
  };

  /** Seed a live composio_subscription activation bound to an instance id (no reconcile needed). */
  const seedComposioActivation = async (wfId: string, instanceId: string, nodeId: string): Promise<void> => {
    const { environmentId, versionId } = await prodPointer(wfId);
    await db.query(
      `INSERT INTO runtime_trigger_activations
         (id, workflow_id, environment_id, trigger_node_id, kind, trigger_type, version_id,
          props, composio_trigger_instance_id, connection_owner_user_id, paused, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'composio_subscription', 'acmecrm.new_deal', $5,
               '{}'::json, $6, $7, false, now(), now())`,
      [randomUUID(), wfId, environmentId, nodeId, versionId, instanceId, userId],
    );
  };

  const countActivations = async (instanceId: string): Promise<number> => {
    const r = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM runtime_trigger_activations WHERE composio_trigger_instance_id = $1`,
      [instanceId],
    );
    return Number(r.rows[0]?.n ?? '0');
  };

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    const keyHash = createHash('sha256').update(keyA, 'utf8').digest('hex');
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'r@e2e.local', 'R', now(), now())`,
      [userId],
    );
    await insertPersonalOrgs(db, { id: orgId, userId: userId, name: 'R' });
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
    listComposioTriggers(app.get(ComposioProvider), 'acmecrm.new_deal');
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  describe('refcounted teardown of a SHARED instance (F2)', () => {
    let wf1 = '';
    let wf2 = '';
    let deleteSpy: jest.SpyInstance;

    beforeAll(async () => {
      wf1 = await deploy(manualDoc('refcount wf1'));
      wf2 = await deploy(manualDoc('refcount wf2'));
    });

    beforeEach(() => {
      deleteSpy = jest.spyOn(app.get(ComposioTriggerProvider), 'deleteTriggerInstance').mockResolvedValue();
    });
    afterEach(() => deleteSpy.mockRestore());

    it('deletes the shared instance only when the LAST holder tears down', async () => {
      const instance = 'ti_shared_seq';
      await seedComposioActivation(wf1, instance, 'sub');
      await seedComposioActivation(wf2, instance, 'sub');

      // First holder tears down — a co-subscriber remains, so the instance is NOT deleted.
      await reconciler().reconcile(wf1);
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(await countActivations(instance)).toBe(1); // wf1's row gone, wf2's remains

      // Last holder tears down — now the instance is deleted exactly once.
      await reconciler().reconcile(wf2);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(deleteSpy).toHaveBeenCalledWith(expect.any(Object), instance);
      expect(await countActivations(instance)).toBe(0);
    });

    it('CONCURRENT last-two teardowns delete the shared instance exactly once (no leak)', async () => {
      const instance = 'ti_shared_conc';
      await seedComposioActivation(wf1, instance, 'sub');
      await seedComposioActivation(wf2, instance, 'sub');

      // The FOR UPDATE lock over the rows sharing this ti_ serializes count → clear-id.
      await Promise.all([reconciler().reconcile(wf1), reconciler().reconcile(wf2)]);

      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(deleteSpy).toHaveBeenCalledWith(expect.any(Object), instance);
      expect(await countActivations(instance)).toBe(0);
    });
  });

  describe('self-healing re-subscribe of a converged activation (F1)', () => {
    let wf = '';
    let slotSpy: jest.SpyInstance;
    let refSpy: jest.SpyInstance;
    let createSpy: jest.SpyInstance;
    const connId = randomUUID();

    const activationRow = async (): Promise<{ id: string; composio_trigger_instance_id: string | null }> => {
      const r = await db.query<{ id: string; composio_trigger_instance_id: string | null }>(
        `SELECT id, composio_trigger_instance_id FROM runtime_trigger_activations
          WHERE workflow_id = $1 AND kind = 'composio_subscription' LIMIT 1`,
        [wf],
      );
      const row = r.rows[0];
      if (!row) throw new Error('no composio activation materialized');
      return row;
    };

    beforeAll(async () => {
      // Spied BEFORE deploy so the inline reconcile resolves a slot and subscribes with no live call.
      slotSpy = jest.spyOn(app.get(ConnectionsService), 'resolveSlotConnection').mockResolvedValue({
        id: connId,
        ownerUserId: userId,
        status: 'active',
        provider: 'acmecrm',
        managed: true,
      });
      refSpy = jest.spyOn(app.get(ConnectionsService), 'managedRef').mockResolvedValue({
        id: connId,
        authType: 'managed',
        status: 'active',
        connectedAccountId: 'ca_1',
      });
      createSpy = jest
        .spyOn(app.get(ComposioTriggerProvider), 'createTriggerInstance')
        .mockResolvedValue('ti_fresh');
      wf = await deploy(composioTriggerDoc());
    });

    afterAll(() => {
      slotSpy.mockRestore();
      refSpy.mockRestore();
      createSpy.mockRestore();
    });

    it('re-subscribes (idempotent upsert) on the sweep — repairs a diverged ti_', async () => {
      await reconciler().reconcile(wf, { selfHeal: true }); // create + subscribe (idempotent)
      const seeded = await activationRow();
      expect(seeded.composio_trigger_instance_id).toBe('ti_fresh');

      // Simulate divergence: the stored id points at an instance Composio no longer has.
      await db.query(
        `UPDATE runtime_trigger_activations SET composio_trigger_instance_id = 'ti_stale' WHERE id = $1`,
        [seeded.id],
      );

      // The descriptor is unchanged (empty plan), so only the sweep's self-heal can repair the id.
      const before = createSpy.mock.calls.length;
      await reconciler().reconcile(wf, { selfHeal: true });
      expect(createSpy.mock.calls.length).toBeGreaterThan(before); // re-subscribed
      expect((await activationRow()).composio_trigger_instance_id).toBe('ti_fresh'); // repaired
    });

    // FIX B: self-heal re-verify is SWEEP-ONLY — an inline reconcile must not pay a Composio round trip.
    it('self-heal re-verify runs on the SWEEP path only, not an inline reconcile', async () => {
      await reconciler().reconcile(wf, { selfHeal: true }); // converge (row exists, id set)
      await activationRow();

      const beforeInline = createSpy.mock.calls.length;
      await reconciler().reconcile(wf); // inline path (no selfHeal) — must NOT re-subscribe
      expect(createSpy.mock.calls.length).toBe(beforeInline);

      await reconciler().reconcile(wf, { selfHeal: true }); // sweep path DOES re-verify
      expect(createSpy.mock.calls.length).toBeGreaterThan(beforeInline);
    });

    it('a check of the subscription that failed says so until one works, which leaves a reason of an event as it is', async () => {
      await reconciler().reconcile(wf, { selfHeal: true });
      const { id } = await activationRow();
      const errorOf = async (): Promise<unknown> =>
        (
          await db.query(
            `SELECT last_error, fault ->> 'during' AS during FROM runtime_trigger_activations WHERE id = $1`,
            [id],
          )
        ).rows[0];
      createSpy.mockRejectedValueOnce(new Error('Composio is down'));
      await reconciler().reconcile(wf, { selfHeal: true });
      expect(await errorOf()).toEqual({ last_error: 'Composio is down', during: 'set_up' });
      await reconciler().reconcile(wf, { selfHeal: true });
      expect(await errorOf()).toEqual({ last_error: null, during: null });

      await db.query(
        `UPDATE runtime_trigger_activations SET last_error = 'this event', fault = '{"reason": "this event", "during": "event"}' WHERE id = $1`,
        [id],
      );
      await reconciler().reconcile(wf, { selfHeal: true });
      expect(await errorOf()).toEqual({ last_error: 'this event', during: 'event' });
      await db.query(`UPDATE runtime_trigger_activations SET last_error = NULL, fault = NULL WHERE id = $1`, [
        id,
      ]);
    });

    it('one that Composio refuses to renew reads as failing at once, and as working once it is renewed', async () => {
      const troubleShown = async (): Promise<unknown> => {
        const health = await app.get(TriggerSignalsService).healthOf([wf]);
        return health.get(wf)![0]!.trouble;
      };
      await reconciler().reconcile(wf, { selfHeal: true });
      expect(await troubleShown()).toBeNull();
      createSpy.mockRejectedValueOnce(new Error('fetch failed'));
      await reconciler().reconcile(wf, { selfHeal: true });
      expect(await troubleShown()).toBeNull();
      createSpy.mockRejectedValueOnce(new ComposioRequestError('the account has expired', 400));
      await reconciler().reconcile(wf, { selfHeal: true });
      expect(await troubleShown()).toMatchObject({ kind: 'failing', fix: 'trigger', lasting: false });
      await reconciler().reconcile(wf, { selfHeal: true });
      expect(await troubleShown()).toBeNull();
    });

    // FIX A: self-heal reads pre-sweep state, so an id-write hitting 0 rows orphans the fresh ti_.
    it('compensates (deletes the fresh ti_) when its row-write hits 0 rows', async () => {
      await reconciler().reconcile(wf, { selfHeal: true }); // converge
      const seeded = await activationRow();

      const deleteSpy = jest
        .spyOn(app.get(ComposioTriggerProvider), 'deleteTriggerInstance')
        .mockResolvedValue();
      // Simulate a concurrent reconcile deleting the row DURING the upsert.
      createSpy.mockImplementationOnce(async () => {
        await db.query(`DELETE FROM runtime_trigger_activations WHERE id = $1`, [seeded.id]);
        return 'ti_orphaned';
      });

      await reconciler().reconcile(wf, { selfHeal: true });

      expect(deleteSpy).toHaveBeenCalledWith(expect.any(Object), 'ti_orphaned');
      deleteSpy.mockRestore();
    });
  });

  describe("a trigger's emptied setting, null once a merge has recorded it", () => {
    const instanceOf = (config: unknown): string => `ti_${JSON.stringify(config)}`;
    const asked: unknown[] = [];
    const live = new Set<string>();
    const deleted: string[] = [];
    let spies: jest.SpyInstance[] = [];

    const idOf = async (wf: string): Promise<string | null> => {
      const { rows } = await db.query<{ composio_trigger_instance_id: string | null }>(
        `SELECT composio_trigger_instance_id FROM runtime_trigger_activations WHERE workflow_id = $1`,
        [wf],
      );
      expect(rows).toHaveLength(1);
      return rows[0]!.composio_trigger_instance_id;
    };
    const sweep = (wf: string): Promise<unknown> => reconciler().reconcile(wf, { selfHeal: true });

    beforeAll(async () => {
      const connections = app.get(ConnectionsService);
      const connection = await connections.createManaged(userId, 'acmecrm', 'ca_emptied');
      // One instance per trigger and settings, as Composio keeps them.
      const composio = (_scope: unknown, method: string, path: string, body?: unknown): Promise<unknown> => {
        if (path.endsWith('/upsert')) {
          const { trigger_config: config } = body as { trigger_config: unknown };
          asked.push(config);
          live.add(instanceOf(config));
          return Promise.resolve({ trigger_id: instanceOf(config) });
        }
        if (method === 'DELETE') {
          const id = decodeURIComponent(path.split('/').at(-1)!);
          deleted.push(id);
          live.delete(id);
          return Promise.resolve({});
        }
        const items = [...live].map((id) => ({ id, connected_account_id: 'ca_emptied' }));
        return Promise.resolve({ items, next_cursor: null });
      };
      spies = [
        jest.spyOn(connections, 'resolveSlotConnection').mockResolvedValue({
          id: connection.id,
          ownerUserId: userId,
          status: 'active',
          provider: 'acmecrm',
          managed: true,
        }),
        jest.spyOn(connections, 'managedRef').mockResolvedValue({
          id: connection.id,
          authType: 'managed',
          status: 'active',
          connectedAccountId: 'ca_emptied',
        }),
        jest
          .spyOn(app.get<ComposioProvider, { request: typeof composio }>(ComposioProvider), 'request')
          .mockImplementation(composio),
      ];
    });
    beforeEach(() => {
      asked.length = 0;
      deleted.length = 0;
      live.clear();
    });
    afterAll(() => spies.forEach((spy) => spy.mockRestore()));

    it('is left out of what Composio is asked for; an empty text or list goes as it is', async () => {
      await deploy(composioTriggerDoc({ pipeline: 'default', interval: null, note: '', stages: [] }));
      expect(asked).toEqual([{ pipeline: 'default', note: '', stages: [] }]);
    });

    it('leaves a running subscription that has none as it is', async () => {
      const wf = await deploy(composioTriggerDoc());
      const id = await idOf(wf);
      await sweep(wf);
      await sweep(wf);
      expect(asked).toEqual([{ pipeline: 'default' }, { pipeline: 'default' }, { pipeline: 'default' }]);
      expect(await idOf(wf)).toBe(id);
      expect([...live]).toEqual([id]);
      expect(deleted).toEqual([]);
    });

    it('swaps a subscription made with a null once, and the one before starts no run and is deleted', async () => {
      const wf = await deploy(composioTriggerDoc({ pipeline: 'won', interval: null }));
      const before = instanceOf({ pipeline: 'won', interval: null });
      live.clear();
      live.add(before);
      await db.query(
        `UPDATE runtime_trigger_activations SET composio_trigger_instance_id = $2 WHERE workflow_id = $1`,
        [wf, before],
      );

      await sweep(wf);
      await sweep(wf);
      const after = instanceOf({ pipeline: 'won' });
      expect(await idOf(wf)).toBe(after);
      expect([...live].sort()).toEqual([after, before].sort());

      const triggers = app.get(TriggersService);
      const delivery = { metadata: { trigger_id: before }, data: {} };
      expect(
        await triggers.fireComposioDelivery({
          body: delivery,
          rawBody: Buffer.from(JSON.stringify(delivery)),
          headers: {},
        }),
      ).toEqual({ fired: 0 });

      await triggers.reapOrphanedComposioSubscriptions();
      await triggers.reapOrphanedComposioSubscriptions();
      expect(deleted).toEqual([before]);
      expect([...live]).toEqual([after]);
    });
  });

  // FIX C: the two-strike reaper deletes a live Composio instance on THIS install's accounts that no live
  // activation references — one Composio project can also serve another install, or the person's own code.
  describe('orphan reaper deletes its own unreferenced instance, keeps a referenced one (FIX C)', () => {
    let wf = '';
    let listSpy: jest.SpyInstance;
    let deleteSpy: jest.SpyInstance;
    const triggers = (): TriggersService => app.get(TriggersService);

    beforeAll(async () => {
      wf = await deploy(manualDoc('reaper wf'));
      await seedComposioActivation(wf, 'ti_referenced', 'sub'); // a LIVE (paused=false) row holds it
      await app.get(ConnectionsService).createManaged(userId, 'acmecrm', 'ca_ours');
    });

    beforeEach(() => {
      deleteSpy = jest.spyOn(app.get(ComposioTriggerProvider), 'deleteTriggerInstance').mockResolvedValue();
      listSpy = jest.spyOn(app.get(ComposioTriggerProvider), 'listActiveInstances').mockResolvedValue([
        { id: 'ti_referenced', connectedAccountId: 'ca_ours' },
        { id: 'ti_orphan', connectedAccountId: 'ca_ours' },
        { id: 'ti_elsewhere', connectedAccountId: 'ca_another_install' },
        { id: 'ti_unattributed', connectedAccountId: null },
      ]);
    });
    afterEach(() => {
      deleteSpy.mockRestore();
      listSpy.mockRestore();
    });

    it('reaps ti_orphan after two strikes; never ti_referenced, nor one on an account it did not connect', async () => {
      // Two-strike grace: the first pass only records the candidate, guarding a subscribe mid-flight.
      await triggers().reapOrphanedComposioSubscriptions();
      expect(deleteSpy).not.toHaveBeenCalled();

      // Second pass: orphaned on both → deleted; ti_referenced is held by a live row → kept.
      await triggers().reapOrphanedComposioSubscriptions();
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(deleteSpy).toHaveBeenCalledWith(expect.any(Object), 'ti_orphan');
      expect(deleteSpy).not.toHaveBeenCalledWith(expect.any(Object), 'ti_referenced');
      expect(deleteSpy).not.toHaveBeenCalledWith(expect.any(Object), 'ti_elsewhere');
      expect(deleteSpy).not.toHaveBeenCalledWith(expect.any(Object), 'ti_unattributed');
    });
  });
});

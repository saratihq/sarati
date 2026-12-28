import { createHash, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client, type Pool, type PoolClient } from 'pg';
import request from 'supertest';

import { ComposioProvider, ComposioRequestError } from '../src/connections/composio.provider';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService } from '../src/connections/connections.service';
import { ACTIVATION_LOCK_SPACE, COMPOSIO_ACCOUNT_LOCK_SPACE } from '../src/database/advisory-lock-spaces';
import { PG_POOL } from '../src/database/tokens';
import { ComposioTriggerProvider } from '../src/providers/composio-trigger.provider';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { listComposioTriggers } from './support/composio-trigger-listing';
import { listenOnLoopback } from './support/listen';
import { seedPlatformKeyEverywhere } from './support/platform-keys';
import { rateMinute } from './support/rate-minute';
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
        keyRevision: 0,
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

    it('one that an earlier release could not set up is said to have failed since at least the upgrade, in whatever words, and an error of an event it left stays until an event answers it', async () => {
      const healthNow = async () => (await app.get(TriggerSignalsService).healthOf([wf])).get(wf)![0]!;
      const leftBy = (error: string, setUp: boolean): Promise<unknown> =>
        db.query(
          `UPDATE runtime_trigger_activations SET last_error = $2, fault = NULL, materialized = CASE WHEN $3 THEN materialized END,
                  composio_trigger_instance_id = CASE WHEN $3 THEN composio_trigger_instance_id END WHERE workflow_id = $1`,
          [wf, error, setUp],
        );
      await reconciler().reconcile(wf, { selfHeal: true });
      await leftBy('this event', true);
      await reconciler().reconcile(wf, { selfHeal: true });
      expect(await healthNow()).toMatchObject({ last_error: 'this event' });

      await leftBy('what an earlier release said of it', false);
      createSpy.mockRejectedValueOnce(new ComposioRequestError('the account has expired', 400));
      await reconciler().reconcile(wf);
      expect((await healthNow()).trouble).toMatchObject({ fix: 'trigger', since_at_least: true });
      await reconciler().reconcile(wf);
      expect(await healthNow()).toMatchObject({ last_error: null, trouble: null });

      await leftBy('what an earlier release said of it', false);
      await reconciler().reconcile(wf);
      expect(await healthNow()).toMatchObject({ last_error: null, trouble: null });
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
          keyRevision: 0,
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
      listSpy = jest.spyOn(app.get(ComposioTriggerProvider), 'listInstances').mockResolvedValue([
        { id: 'ti_referenced', connectedAccountId: 'ca_ours', pause: null },
        { id: 'ti_orphan', connectedAccountId: 'ca_ours', pause: null },
        { id: 'ti_elsewhere', connectedAccountId: 'ca_another_install', pause: null },
        { id: 'ti_unattributed', connectedAccountId: null, pause: null },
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

  // Composio answers one id for one account, trigger and settings, so a delete can name what somebody is just setting up.
  describe('a delete at Composio and a trigger being set up on the same account take turns', () => {
    const ACCOUNT = 'ca_turns';
    const SAME = `ti_${ACCOUNT}_same`;
    /** What Composio holds: each instance's account. */
    const held = new Map<string, string>();
    const calls: string[] = [];
    let spies: jest.SpyInstance[] = [];
    let keeper = '';
    let nextMinute = (): void => undefined;

    interface Gate {
      reached: () => number;
      open: () => void;
      passed: () => Promise<void>;
    }
    const openGate: Gate = { reached: () => 0, open: () => undefined, passed: () => Promise.resolve() };
    const closedGate = (): Gate => {
      let count = 0;
      let open = (): void => undefined;
      const opened = new Promise<void>((resolve) => (open = resolve));
      const passed = (): Promise<void> => {
        count += 1;
        return opened;
      };
      return { reached: () => count, open, passed };
    };
    let deleteGate = openGate;
    let setUpGate = openGate;

    const until = async (what: string, met: () => boolean | Promise<boolean>): Promise<void> => {
      for (
        const start = Date.now();
        Date.now() - start < 8_000;
        await new Promise((r) => setTimeout(r, 20))
      ) {
        if (await met()) return;
      }
      throw new Error(`not within 8 s: ${what}`);
    };
    const locks = async (space: number, granted: boolean): Promise<Array<{ pid: number }>> =>
      (
        await db.query<{ pid: number }>(
          `SELECT l.pid FROM pg_locks l JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database() AND l.locktype = 'advisory'
              AND l.classid = $1 AND l.granted = $2`,
          [space, granted],
        )
      ).rows;
    const cleanUp = (signal?: AbortSignal): Promise<void> =>
      app.get(TriggersService).reapOrphanedComposioSubscriptions(signal);
    const publish = (pipeline: string): Promise<string> => deploy(composioTriggerDoc({ pipeline }));
    const listensOn = async (wf: string): Promise<string | null | undefined> =>
      (
        await db.query<{ id: string | null }>(
          `SELECT composio_trigger_instance_id AS id FROM runtime_trigger_activations WHERE workflow_id = $1`,
          [wf],
        )
      ).rows[0]?.id;
    /** Somebody's publish is at the account's lock, or, were there none, past it and at Composio. */
    const publishIsWaitingOrThrough = (): Promise<void> =>
      until(
        'the publish at the lock or at Composio',
        async () =>
          calls.some((call) => call.startsWith('set up')) ||
          (await locks(COMPOSIO_ACCOUNT_LOCK_SPACE, false)).length > 0,
      );

    beforeAll(async () => {
      nextMinute = rateMinute(app);
      const connections = app.get(ConnectionsService);
      const composio = app.get(ComposioTriggerProvider);
      nextMinute();
      const connection = await connections.createManaged(userId, 'acmecrm', ACCOUNT);
      await db.query(`UPDATE connections SET status = 'active' WHERE id = $1`, [connection.id]);
      keeper = await deploy(manualDoc('keeps the project listed'));
      await seedComposioActivation(keeper, 'ti_kept', 'sub');
      spies = [
        jest.spyOn(connections, 'resolveSlotConnection').mockResolvedValue({
          id: connection.id,
          ownerUserId: userId,
          status: 'active',
          provider: 'acmecrm',
          managed: true,
        }),
        jest
          .spyOn(connections, 'heldComposioAccounts')
          .mockImplementation(() => Promise.resolve(new Set(held.values()))),
        jest
          .spyOn(composio, 'listInstances')
          .mockImplementation(() =>
            Promise.resolve(
              [...held].map(([id, connectedAccountId]) => ({ id, connectedAccountId, pause: null })),
            ),
          ),
        jest.spyOn(composio, 'createTriggerInstance').mockImplementation(async (_scope, params) => {
          const id = `ti_${params.connectedAccountId}_${String(params.triggerConfig.pipeline)}`;
          calls.push(`set up ${id}`);
          await setUpGate.passed();
          held.set(id, params.connectedAccountId);
          return id;
        }),
        jest.spyOn(composio, 'deleteTriggerInstance').mockImplementation(async (_scope, id) => {
          calls.push(`delete ${id}`);
          await deleteGate.passed();
          held.delete(id);
        }),
      ];
    });
    beforeEach(async () => {
      await db.query(`DELETE FROM runtime_trigger_activations WHERE workflow_id <> $1`, [keeper]);
      nextMinute();
      held.clear();
      await cleanUp(); // forgets the left-overs the test before has shown it
      calls.length = 0;
      deleteGate = openGate;
      setUpGate = openGate;
    });
    afterEach(() => {
      deleteGate.open();
      setUpGate.open();
    });
    afterAll(() => spies.forEach((spy) => spy.mockRestore()));

    it('a publish of the trigger the clean-up is deleting waits for that one delete, then sets it up, and it is there', async () => {
      const next = `ti_${ACCOUNT}_next`;
      held.set(SAME, ACCOUNT).set(next, ACCOUNT);
      await cleanUp();
      deleteGate = closedGate();
      setUpGate = closedGate(); // or a quick publish is over before the clean-up comes to the next one
      const cleaning = cleanUp();
      await until('the delete at Composio', () => deleteGate.reached() === 1);

      const published = publish('same');
      await publishIsWaitingOrThrough();
      deleteGate.open();
      await cleaning;
      setUpGate.open();
      const wf = await published;

      expect(await listensOn(wf)).toBe(SAME);
      expect([...held.keys()]).toEqual([next, SAME]);
      expect(calls).toEqual([`delete ${SAME}`, `set up ${SAME}`]);
    });

    it('a publish of the trigger another workflow is just giving up waits for that delete too', async () => {
      const before = await publish('same');
      calls.length = 0;
      deleteGate = closedGate();
      await db.query(`DELETE FROM workflow_env_pointers WHERE workflow_id = $1`, [before]);
      const givingUp = reconciler().reconcile(before);
      await until('the delete at Composio', () => deleteGate.reached() === 1);

      const published = publish('same');
      await publishIsWaitingOrThrough();
      deleteGate.open();
      await givingUp;
      const wf = await published;

      expect(await listensOn(wf)).toBe(SAME);
      expect([...held.keys()]).toEqual([SAME]);
      expect(calls).toEqual([`delete ${SAME}`, `set up ${SAME}`]);
    });

    it('the clean-up leaves an account somebody is publishing on for its next pass, waiting for nobody', async () => {
      const other = `ti_${ACCOUNT}_other`;
      held.set(SAME, ACCOUNT).set(other, ACCOUNT);
      await cleanUp();
      setUpGate = closedGate();
      const published = publish('same');
      await until('the publish at Composio', () => setUpGate.reached() === 1);
      const [activation, account] = await Promise.all([
        locks(ACTIVATION_LOCK_SPACE, true),
        locks(COMPOSIO_ACCOUNT_LOCK_SPACE, true),
      ]);
      expect(account).toHaveLength(1);
      expect(activation).toEqual(account); // both on the publish's one connection

      await cleanUp();
      expect(calls).toEqual([`set up ${SAME}`]);

      setUpGate.open();
      const wf = await published;
      expect(await listensOn(wf)).toBe(SAME);
      await cleanUp();
      expect(calls).toEqual([`set up ${SAME}`, `delete ${other}`]);
      expect([...held.keys()]).toEqual([SAME]);
    });

    it('the clean-up asks again before each delete whether a live workflow holds the trigger by now', async () => {
      const first = `ti_${ACCOUNT}_first`;
      held.set(first, ACCOUNT).set(SAME, ACCOUNT);
      await cleanUp();
      deleteGate = closedGate();
      const cleaning = cleanUp();
      await until('the first delete at Composio', () => deleteGate.reached() === 1);
      await seedComposioActivation(await deploy(manualDoc('took it meanwhile')), SAME, 'sub');
      deleteGate.open();
      await cleaning;

      expect(calls).toEqual([`delete ${first}`]);
      expect([...held.keys()]).toEqual([SAME]);
    });

    it('a stop lets the clean-up finish the delete it is at, and start no other', async () => {
      const left = `ti_${ACCOUNT}_left`;
      held.set(SAME, ACCOUNT).set(left, ACCOUNT);
      await cleanUp();
      deleteGate = closedGate();
      const stop = new AbortController();
      const cleaning = cleanUp(stop.signal);
      await until('the first delete at Composio', () => deleteGate.reached() === 1);
      stop.abort();
      deleteGate.open();
      await cleaning;
      expect([...held.keys()]).toEqual([left]);
    });

    it('two publishes on one account are at Composio at once', async () => {
      setUpGate = closedGate();
      const published = [publish('one'), publish('two')];
      await until('both at Composio', () => setUpGate.reached() === 2);
      expect(await locks(COMPOSIO_ACCOUNT_LOCK_SPACE, false)).toEqual([]);
      setUpGate.open();
      expect(await Promise.all((await Promise.all(published)).map(listensOn))).toEqual([
        `ti_${ACCOUNT}_one`,
        `ti_${ACCOUNT}_two`,
      ]);
    });

    it('five deletes at once, on five accounts, hold one database connection, and ask it one thing at a time', async () => {
      for (let i = 0; i < 6; i += 1) held.set(`ti_${i}`, `ca_${i}`);
      await cleanUp();
      deleteGate = closedGate();
      const pool = app.get<Pool>(PG_POOL);
      const connections: jest.SpyInstance[] = [];
      let asked = 0;
      let askedAtOnce = 0;
      const listen = (client: PoolClient): void => {
        const connection = client as unknown as { query(...question: unknown[]): Promise<unknown> };
        const query = connection.query.bind(connection);
        const asking = jest.spyOn(connection, 'query').mockImplementation((...question) => {
          asked += 1;
          askedAtOnce = Math.max(askedAtOnce, asked);
          return query(...question).finally(() => (asked -= 1));
        });
        connections.push(asking);
      };
      pool.on('acquire', listen);
      const cleaning = cleanUp();
      await until('five deletes at Composio', () => deleteGate.reached() === 5);
      const holders = (await locks(COMPOSIO_ACCOUNT_LOCK_SPACE, true)).map(({ pid }) => pid);
      expect(holders).toHaveLength(5);
      expect(new Set(holders).size).toBe(1);
      expect(pool.totalCount - pool.idleCount).toBe(1);

      deleteGate.open();
      await cleaning;
      pool.off('acquire', listen);
      for (const connection of connections) connection.mockRestore();
      expect(held.size).toBe(0);
      expect(connections).toHaveLength(1);
      expect(askedAtOnce).toBe(1);
      expect(await locks(COMPOSIO_ACCOUNT_LOCK_SPACE, true)).toEqual([]);
    });
  });
});

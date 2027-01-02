import { randomBytes } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Pool, PoolClient } from 'pg';
import { In } from 'typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { runBounded } from '../../common/bounded';
import { withDeadline } from '../../common/deadline';
import { DomainError } from '../../common/domain-error';
import { errorMessage } from '../../common/error-message';
import { whole } from '../../common/whole-json';
import { ConnectionsService } from '../../connections/connections.service';
import { appName } from '../../connections/app-name';
import {
  endedAccount,
  heldTriggerEffect,
  heldTriggerText,
  type WhileHeld,
} from '../../connections/environment-account-texts';
import { credentialRefusal, type RefusedKeyMark } from '../../connections/refused-key';
import type { EnvironmentPlace } from '../../connections/environment-place';
import type { RunAsRefusal } from '../../connections/run-as-account';
import type { EnvConfig } from '../../config/env.config';
import { newId, now } from '../../database/ids';
import { rawMutate, rawQuery } from '../../database/raw-query';
import { RuntimeTriggerActivationEntity } from '../../database/entities/runtime-trigger-activation.entity';
import { TriggerRetiredWebhookEntity } from '../../database/entities/trigger-retired-webhook.entity';
import { PG_POOL } from '../../database/tokens';
import type { WorkflowIR } from '../../ir/models';
import { ComposioTriggerProvider } from '../../providers/composio-trigger.provider';
import {
  MANAGED_INTEGRATION_PROVIDER,
  type ManagedIntegrationProvider,
} from '../../providers/managed-integration-provider';
import { InMemoryStore, type ProviderStore } from '../../providers/provider-store';
import { SdkPollingProvider } from '../../providers/sdk-polling.provider';
import {
  SdkWebhookProvider,
  WEBHOOK_REGISTRATION_KEY,
  WEBHOOK_SECRET_KEY,
  WebhookAccountGoneError,
  WebhookCredentialError,
} from '../../providers/sdk-webhook.provider';
import { storedReason } from '../activation-error';
import { failureOf, refusedKeyFailure, VersionCannotRun } from '../activation-failure';
import {
  failedAt,
  type Failure,
  type FaultMoment,
  faultOf,
  hasUnknownError,
  WORKED,
} from '../activation-fault';
import { withActivationLock } from '../activation-lock';
import { DbActivationStore } from '../activation-store';
import { beginSetUp, keepOrThrowAway, lockActivation } from '../waiting-events.service';
import { heldByLiveActivation, whileNoneIsDeleted, whileNoneIsSetUp } from '../composio-account-lock';
import {
  legacyRegistrationOf,
  type RegisteredWebhook,
  registeredWebhookOf,
  sameAddress,
  sameRegistration,
  webhookRegistrationOf,
} from '../registered-webhook';
import { SCHEDULE_CURSOR_KEY } from '../schedule';
import { TriggerSignalsService } from '../trigger-signals.service';
import { WebhookDeleteFence } from './webhook-delete-fence';
import { servedWebhookUrl } from './webhook-url';
import { activationKeyOf, actualOf, holdsTrigger } from './activation-row';
import {
  activationKindOf,
  decideTriggerSlots,
  firesWhileHeld,
  heldBackBySlot,
  listensAsSlot,
  type TriggerSlotDecision,
} from './trigger-kind';
import {
  type ActivationKey,
  activationKeyString,
  applyFinished,
  type ConnectionRef,
  type DesiredActivation,
  type MaterializedActivation,
} from './trigger-activation';
import { PlatformKeysService, type PlatformKeyScope } from '../../platform/platform-keys.service';
import {
  deriveDesiredActivations,
  reconcileActivations,
  type ActivationUpdate,
  type EnvPointerInput,
  type ReconcilePlan,
} from './reconcile';
import { lockWorkflowForPointerMove } from '../../workflows/workflow-row-lock';

/** How long, in ms, a teardown waits on an app's webhook delete before leaving it to a retry. */
export const WEBHOOK_DELETE_WAIT_MS = Symbol('WEBHOOK_DELETE_WAIT_MS');

/** Cap the self-heal re-subscribe fan-out so one slow Composio upsert can't stall the whole sweep. */
const SELFHEAL_CONCURRENCY = 5;

const NOT_SAID_DELETED = 'the app did not answer that it deleted it';

/** What became of a pending delete: done with, not to be found with the key asked with, or kept. */
type RetriedDelete = 'done' | 'not_found' | 'kept';

/** One connected account at Composio, null once Sarati has it no more, its project's scope, and the database connection that holds the account's lock. */
interface OnComposioAccount {
  scope: PlatformKeyScope;
  connectedAccountId: string | null;
  connection: PoolClient;
}

/** One env pointer as reconcile reads it: which version answers, in which env (id + name). */
interface PointerRow {
  environment_id: string;
  environment: string;
  /** Whether the environment is a personal workspace's. */
  personal: boolean;
  version_id: string;
}

// Of a pointer's workflow `w`: a switched-off one's pointers have no trigger set up, as if each were removed, until it is on again (constitution row 11).
const ANSWERS = 'w.switched_off_at IS NULL';

// An activation insert re-checks the pointer it serves and its workflow's switch, waiting out a change in flight, so a plan read before it inserts nothing (constitution row 11).
async function pointerStillServes(em: EntityManager, key: DesiredActivation['key']): Promise<boolean> {
  const rows = await rawQuery(
    em,
    `SELECT 1 FROM workflow_env_pointers p JOIN workflows w ON w.id = p.workflow_id
      WHERE p.workflow_id = $1 AND p.environment_id = $2 AND ${ANSWERS} FOR KEY SHARE OF p`,
    [key.workflowId, key.environmentId],
  );
  return rows.length > 0;
}

/**
 * The trigger-activation RECONCILER — the definition site of the invariant
 * "trigger activations are derived state": DESIRED (env pointers × version-doc trigger
 * nodes) diffed against ACTUAL (`runtime_trigger_activations`), applied idempotently.
 * Trigger identity comes from the compiler's `isTriggerNode` — never re-declared here.
 */
@Injectable()
export class TriggerReconcilerService {
  private readonly logger = new Logger(TriggerReconcilerService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sdkWebhooks: SdkWebhookProvider,
    private readonly sdkPolling: SdkPollingProvider,
    @Inject(MANAGED_INTEGRATION_PROVIDER) private readonly lifecycle: ManagedIntegrationProvider,
    private readonly composioTriggers: ComposioTriggerProvider,
    private readonly connections: ConnectionsService,
    private readonly signals: TriggerSignalsService,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly platformKeys: PlatformKeysService,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(WEBHOOK_DELETE_WAIT_MS) private readonly deleteWaitMs: number,
  ) {}

  /** The last queued reconcile per workflow; absent when none is in flight. In-process only. */
  private readonly tails = new Map<string, Promise<void>>();

  /** Pending deletes queued for a retry or being retried, by id. In-process only. */
  private readonly retrying = new Set<string>();

  /** The queued retries of pending deletes, which run one at a time, apart from every reconcile. */
  private retries: Promise<void> = Promise.resolve();

  private readonly deleteFence = new WebhookDeleteFence();

  /** Wire the inline reconcile path so pointer/slot moves converge even when pg-boss is off. */
  registerInline(): void {
    // Inline reconciles do NOT run the self-heal re-verify pass — that is sweep-only.
    this.signals.registerInline((workflowId) => this.reconcile(workflowId));
  }

  /** Converge one workflow to its desired set from COMMITTED pointers, one reconcile at a time; its pending deletes are then queued for a retry it never waits for. */
  async reconcile(workflowId: string, opts: { selfHeal?: boolean } = {}): Promise<void> {
    const previous = this.tails.get(workflowId) ?? Promise.resolve();
    const run = previous.then(() => this.reconcileOnce(workflowId, opts));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(workflowId, tail);
    try {
      this.queueRetries(await run);
    } finally {
      if (this.tails.get(workflowId) === tail) this.tails.delete(workflowId);
    }
  }

  /** Resolves once every pending delete queued for a retry so far has been retried. */
  async retriesSettled(): Promise<void> {
    await this.retries;
  }

  private async reconcileOnce(
    workflowId: string,
    opts: { selfHeal?: boolean },
  ): Promise<TriggerRetiredWebhookEntity[]> {
    const em = this.dataSource.manager;
    const pendingDeletes = await em.find(TriggerRetiredWebhookEntity, { where: { workflowId } });
    // The env's name comes from its row, as the intake resolves it, never from the pointer's copy of it.
    const pointers = await rawQuery<PointerRow>(
      em,
      `SELECT p.environment_id, e.name AS environment, p.version_id, o.is_personal AS personal
         FROM workflow_env_pointers p
         JOIN environments e ON e.id = p.environment_id
         JOIN organizations o ON o.id = e.org_id
         JOIN workflows w ON w.id = p.workflow_id
        WHERE p.workflow_id = $1 AND ${ANSWERS}`,
      [workflowId],
    );

    const envNameById = new Map(pointers.map((p) => [p.environment_id, p.environment]));
    const irByVersion = await this.loadIrs(pointers.map((p) => p.version_id));
    const pointerInputs: EnvPointerInput[] = [];
    for (const p of pointers) {
      const ir = irByVersion.get(p.version_id);
      if (ir) pointerInputs.push({ environmentId: p.environment_id, versionId: p.version_id, ir });
    }

    const actualRows = await em.find(RuntimeTriggerActivationEntity, { where: { workflowId } });
    const rowByKey = new Map(actualRows.map((r) => [activationKeyString(activationKeyOf(r)), r]));
    const actual = actualRows.map((r) => actualOf(r));

    // The pure derive is synchronous, so slots must be resolved up front.
    const placeById = new Map(
      pointers.map((p) => [p.environment_id, { name: p.environment, personal: p.personal }]),
    );
    const slots = await this.resolveSlots(pointerInputs, placeById);
    // Read before any set-up reads the key itself, so one replaced meanwhile registers a webhook once more, never once less.
    const keyRevisions = await this.connections.keyRevisionsOf([
      ...[...slots.values()].flatMap(({ account }) => account?.id ?? []),
      ...actualRows.flatMap((r) => r.connectionId ?? []),
    ]);
    const desired = deriveDesiredActivations({
      workflowId,
      pointers: pointerInputs,
      kindOf: (node) => activationKindOf(node.node_type),
      connectionOf: (envId, node) =>
        listensAs(
          slots.get(triggerKey(envId, node.id)),
          rowByKey.get(activationKeyString({ workflowId, environmentId: envId, triggerNodeId: node.id })),
        ),
      webhookUrlOf: (envId, kind) =>
        kind === 'registered_webhook'
          ? this.webhookUrl({ workflowId, environmentId: envId }, envNameById)
          : null,
      keyRevisionOf: (kind, connection) => {
        const revisions = keyRevisions.get(connection?.connectionId ?? '');
        return (kind === 'registered_webhook' ? revisions?.key : revisions?.account) ?? 0;
      },
    });

    const plan = reconcileActivations(desired, actual);
    // Each op is isolated: a failure lands on the row's `last_error` and never aborts the
    // rest of the sweep — the next reconcile re-converges.
    for (const d of plan.toCreate) {
      await this.applyCreate(d, slots).catch((err) => this.logApplyError('create', d.key, err));
    }
    for (const u of [...plan.toUpdate, ...restatements(plan, desired, rowByKey, slots)]) {
      const row = rowByKey.get(activationKeyString(u.actual.key));
      if (row)
        await this.applyUpdate(row, u, envNameById, slots).catch((err) =>
          this.applyFailed('update', row, err),
        );
    }
    for (const d of plan.toDelete) {
      const row = rowByKey.get(activationKeyString(d.key));
      if (row) await this.applyDelete(row, envNameById).catch((err) => this.applyFailed('delete', row, err));
    }
    if (opts.selfHeal) await this.selfHealComposioSubscriptions(desired, rowByKey, plan, slots);
    return pendingDeletes;
  }

  /**
   * Re-subscribe every live `composio_subscription` the plan didn't already materialize,
   * repairing a stored `ti_…` that diverged from Composio (the upsert is idempotent, so an
   * already-correct row is a no-op). Sweep-only, and bounded-parallel to spare the upstream.
   */
  private async selfHealComposioSubscriptions(
    desired: DesiredActivation[],
    rowByKey: Map<string, RuntimeTriggerActivationEntity>,
    plan: ReconcilePlan,
    slots: SlotReads,
  ): Promise<void> {
    // Rows the plan already stood up this sweep — don't pay a second upsert for them.
    const materialized = new Set<string>();
    for (const d of plan.toCreate) materialized.add(activationKeyString(d.key));
    for (const u of plan.toUpdate) {
      if (u.cursorAction === 'reset') materialized.add(activationKeyString(u.actual.key));
    }
    const targets: Array<{ id: string; desired: DesiredActivation }> = [];
    for (const d of desired) {
      if (d.kind !== 'composio_subscription' || d.paused) continue;
      if (heldBackBySlot({ ...d, held: isHeld(d, slots) })) continue;
      const keyStr = activationKeyString(d.key);
      if (materialized.has(keyStr)) continue;
      const row = rowByKey.get(keyStr);
      if (!row) continue; // no actual row yet — the next sweep converges it
      targets.push({ id: row.id, desired: d });
    }
    await runBounded(targets, SELFHEAL_CONCURRENCY, ({ id, desired: d }) =>
      withActivationLock(this.pool, id, (connection) => this.standUp(id, d, connection)).catch((err) =>
        this.logApplyError('selfheal', d.key, err),
      ),
    );
  }

  // A failed apply stays visible on its row; the row still disagrees with what is desired, so a later pass applies it again.
  private async applyFailed(
    op: 'update' | 'delete',
    row: RuntimeTriggerActivationEntity,
    err: unknown,
  ): Promise<void> {
    this.logApplyError(op, activationKeyOf(row), err);
    await this.recordFailure(row.id, err, op === 'delete' ? 'delete' : 'set_up').catch((recordErr: unknown) =>
      this.logger.warn(`activation ${row.id}: could not record the failed ${op}: ${errorMessage(recordErr)}`),
    );
  }

  private logApplyError(op: string, key: DesiredActivation['key'], err: unknown): void {
    this.logger.warn(`activation ${op} ${activationKeyString(key)} failed: ${errorMessage(err)}`);
  }

  /** The periodic safety net: reconcile every workflow with an env pointer, an activation or a pending webhook delete; `signal` ends it between workflows. */
  async sweepAll(signal?: AbortSignal): Promise<void> {
    const em = this.dataSource.manager;
    const rows = await rawQuery<{ workflow_id: string }>(
      em,
      `SELECT DISTINCT workflow_id FROM workflow_env_pointers WHERE environment_id IS NOT NULL
       UNION
       SELECT DISTINCT workflow_id FROM runtime_trigger_activations
       UNION
       SELECT DISTINCT workflow_id FROM trigger_retired_webhooks`,
    );
    let swept = 0;
    for (const { workflow_id } of rows) {
      if (signal?.aborted) break;
      try {
        // The sweep is the ONLY caller that runs the self-heal re-verify pass.
        await this.reconcile(workflow_id, { selfHeal: true });
      } catch (err) {
        this.logger.error(`reconcile sweep of ${workflow_id} failed: ${errorMessage(err)}`);
      }
      swept += 1;
    }
    if (swept < rows.length) {
      this.logger.log(`trigger reconcile sweep: stopped after ${swept} of ${rows.length} workflow(s)`);
    } else if (rows.length > 0) {
      this.logger.log(`trigger reconcile sweep: ${rows.length} workflow(s)`);
    }
  }

  /** Queue a reconcile of every workflow with an activation whose last apply did not finish (a poll passes it over) or that listens as its slot, as every registered webhook does, so its account's status and its webhook's URL are judged afresh after a stretch no build of this one saw; and of every workflow whose activations differ from its pointers' triggers, one missing, on another version, or standing for none. */
  async reconcileStale(): Promise<void> {
    const rows = await this.dataSource.manager.find(RuntimeTriggerActivationEntity);
    const stale = rows.filter((r) => {
      const actual = actualOf(r);
      return !applyFinished(actual) || listensAsSlot(actual);
    });
    const drifted = await this.driftedFromPointers(rows);
    for (const workflowId of new Set([...stale.map((r) => r.workflowId), ...drifted])) {
      await this.signals.enqueue(workflowId);
    }
  }

  // A reconcile lost before it ran, or a pointer migration 050 links, leaves activations short of, behind or beyond its pointers' triggers (constitution row 11).
  private async driftedFromPointers(rows: RuntimeTriggerActivationEntity[]): Promise<string[]> {
    const pointers = await rawQuery<Omit<PointerRow, 'environment'> & { workflow_id: string }>(
      this.dataSource.manager,
      `SELECT p.workflow_id, p.environment_id, p.version_id
         FROM workflow_env_pointers p
         JOIN environments e ON e.id = p.environment_id
         JOIN workflows w ON w.id = p.workflow_id
        WHERE ${ANSWERS}`,
    );
    const irByVersion = await this.loadIrs(pointers.map((p) => p.version_id));
    const desired = pointers.flatMap((p) => {
      const ir = irByVersion.get(p.version_id);
      if (!ir) return [];
      return deriveDesiredActivations({
        workflowId: p.workflow_id,
        pointers: [{ environmentId: p.environment_id, versionId: p.version_id, ir }],
        kindOf: (node) => activationKindOf(node.node_type),
        connectionOf: () => null,
        webhookUrlOf: () => null,
        keyRevisionOf: () => 0,
      });
    });
    const versionByKey = new Map(rows.map((r) => [activationKeyString(activationKeyOf(r)), r.versionId]));
    const desiredKeys = new Set(desired.map((d) => activationKeyString(d.key)));
    return [
      ...desired
        .filter((d) => versionByKey.get(activationKeyString(d.key)) !== d.versionId)
        .map((d) => d.key.workflowId),
      ...rows
        .filter((r) => !desiredKeys.has(activationKeyString(activationKeyOf(r))))
        .map((r) => r.workflowId),
    ];
  }

  // ─── apply ───

  private async applyCreate(desired: DesiredActivation, slots: SlotReads): Promise<void> {
    const id = newId();
    const ts = now();
    const heldBack = heldBackBySlot(desired);
    const standsUp = !heldBack && !desired.paused;
    const row = this.dataSource.manager.create(RuntimeTriggerActivationEntity, {
      id,
      workflowId: desired.key.workflowId,
      environmentId: desired.key.environmentId,
      triggerNodeId: desired.key.triggerNodeId,
      kind: desired.kind,
      triggerType: desired.triggerType,
      versionId: desired.versionId,
      props: desired.props,
      connectionId: desired.connection?.connectionId ?? null,
      connectionOwnerUserId: desired.connection?.ownerUserId ?? null,
      paused: desired.paused,
      webhookUrl: desired.webhookUrl,
      keyRevision: desired.keyRevision,
      held: false,
      lastPolledAt: null,
      ...WORKED,
      createdAt: ts,
      updatedAt: ts,
      // Paused or held back stands nothing up, so that much is already in effect.
      materialized: standsUp ? null : materializedOf(desired),
    });
    if (heldBack) Object.assign(row, failedAt(row, slotFailure(desired, slots, null, false)));
    await withActivationLock(this.pool, id, async (connection) => {
      const created = await this.dataSource.transaction(async (em) => {
        await lockWorkflowForPointerMove(em, desired.key.workflowId);
        if (!(await pointerStillServes(em, desired.key))) return false;
        await em.save(RuntimeTriggerActivationEntity, row);
        return true;
      });
      if (created && standsUp) await this.standUp(id, desired, connection, true);
    });
  }

  private async applyUpdate(
    row: RuntimeTriggerActivationEntity,
    update: ActivationUpdate,
    envName: Map<string, string>,
    slots: SlotReads,
  ): Promise<void> {
    const { desired } = update;
    const live = liveOf(row);
    const held = isHeld(desired, slots);
    const heldBack = heldBackBySlot({ ...desired, held });
    await withActivationLock(this.pool, row.id, async (connection) => {
      // As its last check left it, which may have ended since the plan was read.
      const { lastError, fault, lastPolledAt } =
        (await this.dataSource.manager.findOne(RuntimeTriggerActivationEntity, { where: { id: row.id } })) ??
        row;
      Object.assign(row, { lastError, fault, lastPolledAt });
      // A 'keep' leaves the cursor/subscription untouched, and a held row asks nothing of its app; a 'reset' tears down what is live and starts from now.
      const anew = update.cursorAction === 'reset' && !held;
      const { kind, triggerType, props, connectionId, keyRevision } = row;
      describeRow(row, update, held, heldBack ? slotFailure(desired, slots, row, held) : null);
      await this.dataSource.transaction(async (em) => {
        // First its row's lock, as an event stored for it takes: one stored before is judged here, and none after for what the row held.
        await lockActivation(em, row.id);
        await em.save(RuntimeTriggerActivationEntity, row);
        if (anew)
          await keepOrThrowAway(em, row.id, { kind, triggerType, props, connectionId, keyRevision }, row);
      });
      if (!anew) return;
      await this.teardown(row, live, envName, connection);
      if (desired.paused || heldBack) {
        await this.recordMaterialized(row.id, desired);
        return;
      }
      await this.standUp(row.id, desired, connection, true);
    });
  }

  private async applyDelete(
    row: RuntimeTriggerActivationEntity,
    envName: Map<string, string>,
  ): Promise<void> {
    await withActivationLock(this.pool, row.id, async (connection) => {
      await this.teardown(row, liveOf(row), envName, connection);
      await this.dataSource.manager.delete(RuntimeTriggerActivationEntity, { id: row.id }); // store cascades
    });
  }

  // Set up `anew`, unlike a renewal, an app's trigger gets its new number before the app is told of it, so no event carries the next one's.
  private async standUp(
    activationId: string,
    desired: DesiredActivation,
    connection: PoolClient,
    anew = false,
  ): Promise<void> {
    try {
      if (anew && (desired.kind === 'registered_webhook' || desired.kind === 'composio_subscription'))
        await beginSetUp(this.dataSource, activationId, desired.connection?.connectionId ?? null);
      await this.materialize(activationId, desired, connection);
    } catch (err) {
      // The operator gets the error as thrown; the row carries the copy the user reads.
      this.logger.warn(`activation ${activationId}: ${errorMessage(err)}`);
      await this.recordFailure(activationId, err, 'set_up');
      return;
    }
    await this.recordMaterialized(activationId, desired);
  }

  // What was set up answers a failed set-up and the checks that failed before it, never an app's event or a slot's refusal; an earlier release's error, only where it wasn't set up before.
  private async recordMaterialized(activationId: string, desired: DesiredActivation): Promise<void> {
    await rawMutate(
      this.dataSource.manager,
      `UPDATE runtime_trigger_activations a
          SET materialized = CAST($2 AS jsonb),
              last_error = CASE WHEN answered THEN NULL ELSE a.last_error END,
              fault = CASE WHEN answered THEN NULL ELSE a.fault END
         FROM (SELECT id, CASE WHEN fault ->> 'reason' = last_error THEN fault ->> 'during' IN ('set_up', 'check')
                               ELSE materialized IS DISTINCT FROM CAST($2 AS jsonb) END AS answered
                 FROM runtime_trigger_activations WHERE id = $1 FOR UPDATE) known
        WHERE a.id = known.id`,
      [activationId, JSON.stringify(materializedOf(desired))],
    );
  }

  // ─── provider materialization / teardown (per kind) ───

  /** Stand up the live side-effect for an activation, whose lock `connection` holds; throws so the caller records the failure. */
  private async materialize(
    activationId: string,
    desired: DesiredActivation,
    connection: PoolClient,
  ): Promise<void> {
    const store = new DbActivationStore(this.dataSource.manager, activationId);
    switch (desired.kind) {
      case 'schedule':
        await store.put(SCHEDULE_CURSOR_KEY, now().toISOString());
        return;
      case 'registered_webhook':
        await this.registerWebhook(activationId, desired);
        return;
      case 'polling':
        // A discarded seed primes the dedup watermark; until one succeeds the poll cycle passes the activation over.
        if (this.sdkPolling.isPollingTrigger(desired.triggerType)) {
          await this.sdkPolling.enable(desired.triggerType, {
            externalUserId: desired.connection?.ownerUserId ?? '',
            props: desired.props,
            auth: desired.connection ? { connectionId: desired.connection.connectionId } : null,
            store,
          });
          return;
        }
        await this.lifecycle.enableTrigger({
          externalUserId: desired.connection?.ownerUserId ?? '',
          triggerId: desired.triggerType,
          props: desired.props,
          auth: desired.connection ? { connectionId: desired.connection.connectionId } : undefined,
          store,
        });
        return;
      case 'composio_subscription':
        await this.subscribeComposio(activationId, desired, connection);
        return;
      case 'webhook':
        return; // the per-(workflow,env) URL IS the deployment — nothing to stand up
      case 'chat':
        return; // ditto
    }
  }

  // Tears down what `live` stood up, and any webhook the store records whatever `live` says, then empties the store.
  private async teardown(
    row: RuntimeTriggerActivationEntity,
    live: MaterializedActivation,
    envName: Map<string, string>,
    connection: PoolClient,
  ): Promise<void> {
    const store = new DbActivationStore(this.dataSource.manager, row.id);
    await this.unregisterWebhook(row, live, store, envName);
    if (live.kind === 'polling' && !this.sdkPolling.isPollingTrigger(live.triggerType)) {
      // SDK polling holds no remote subscription; only the hand-polled Composio-poll rail has a disable.
      await this.lifecycle.disableTrigger({
        externalUserId: live.connection?.ownerUserId ?? '',
        triggerId: live.triggerType,
        props: live.props,
        auth: live.connection ? { connectionId: live.connection.connectionId } : undefined,
        store,
      });
    } else if (live.kind === 'composio_subscription') {
      await this.unsubscribeComposio(row, live, connection);
    }
    await store.clear();
  }

  private async unregisterWebhook(
    row: RuntimeTriggerActivationEntity,
    live: MaterializedActivation,
    store: DbActivationStore,
    envName: Map<string, string>,
  ): Promise<void> {
    const stored = await store.get<unknown>(WEBHOOK_REGISTRATION_KEY);
    if (stored === null) return;
    const webhook =
      registeredWebhookOf(stored) ?? (await this.legacyWebhook(row, live, stored, store, envName));
    if (!webhook || (await this.registrationHeld(webhook, row.id))) return;
    if (await this.waitsForAccount(webhook)) {
      this.logger.warn(
        `activation ${row.id}: ${webhookLabel(webhook)} is deleted once the account it was registered with is active again`,
      );
      await this.retire(row, webhook, "the account it was registered with isn't active");
      return;
    }
    const key = await this.keyRevisionOf(webhook);
    // A delete still running past the wait stays in the fence, so a stand-up handed its handle waits for it to land.
    const attempt = this.deleteFence.deleting(webhook, () =>
      this.disableWebhook(webhook, new InMemoryStore()),
    );
    try {
      if (!(await this.withinDeleteWait(attempt))) await this.retire(row, webhook, NOT_SAID_DELETED, key);
    } catch (err) {
      // One whose account is gone is named by the retry that gives it up.
      if (!(err instanceof WebhookAccountGoneError)) {
        this.logger.warn(
          `activation ${row.id}: ${webhookLabel(webhook)} was not deleted, and its delete is kept: ${errorMessage(err)}`,
        );
      }
      const refusedWith = err instanceof WebhookCredentialError ? key : null;
      this.dropOnceDeleted(await this.retire(row, webhook, errorMessage(err), refusedWith), attempt);
    }
  }

  // An app that answers only after the wait that it deleted the webhook answers a retry with a 404, which proves nothing.
  private dropOnceDeleted(entryId: string, attempt: Promise<boolean>): void {
    attempt
      .catch(() => false)
      .then(async (deleted) => {
        if (deleted) await this.dataSource.manager.delete(TriggerRetiredWebhookEntity, { id: entryId });
      })
      .catch((err: unknown) =>
        this.logger.warn(
          `pending webhook delete ${entryId} landed but was not dropped: ${errorMessage(err)}`,
        ),
      );
  }

  // Read before a delete reads the key itself, so with one replaced meanwhile the app is asked once more, never once less.
  private async keyRevisionOf({ connection }: RegisteredWebhook): Promise<number | null> {
    if (!connection) return null;
    const revisions = await this.connections.keyRevisionsOf([connection.connectionId]);
    return revisions.get(connection.connectionId)?.key ?? null;
  }

  // A webhook is never deleted with an account that isn't active (#11); one whose account is gone is given up by its retry.
  private async waitsForAccount(webhook: RegisteredWebhook): Promise<boolean> {
    if (!webhook.connection) return false;
    const status = await this.statusOf(webhook.connection);
    return status !== undefined && status !== 'active';
  }

  private async statusOf(account: ConnectionRef): Promise<string | undefined> {
    const own = await this.connections.ownConnections(account.ownerUserId, [account.connectionId]);
    return own.get(account.connectionId)?.status;
  }

  private withinDeleteWait(attempt: Promise<boolean>): Promise<boolean> {
    return withDeadline(
      attempt,
      this.deleteWaitMs,
      () => new Error(`the app did not answer the delete within ${this.deleteWaitMs}ms`),
    );
  }

  // A bare handle an earlier release stored names no trigger type; only a row still live as a registered webhook supplies one.
  private async legacyWebhook(
    row: RuntimeTriggerActivationEntity,
    live: MaterializedActivation,
    stored: unknown,
    store: DbActivationStore,
    envName: Map<string, string>,
  ): Promise<RegisteredWebhook | null> {
    const registration = legacyRegistrationOf(stored);
    if (!registration || live.kind !== 'registered_webhook') {
      const hook = registration ? `webhook ${registration.subscriptionId}` : 'a webhook';
      this.logger.warn(
        `activation ${row.id} (workflow ${row.workflowId}): ${hook} registered by an earlier release does not ` +
          `record its trigger, so it cannot be deleted from here — delete it in the app`,
      );
      return null;
    }
    return {
      triggerType: live.triggerType,
      props: live.props,
      connection: live.connection,
      webhookUrl: this.webhookUrl(activationKeyOf(row), envName),
      secret: (await store.get<string>(WEBHOOK_SECRET_KEY)) ?? '',
      registration,
    };
  }

  private disableWebhook(webhook: RegisteredWebhook, store: ProviderStore): Promise<boolean> {
    return this.sdkWebhooks.disable({
      externalUserId: webhook.connection?.ownerUserId ?? '',
      type: webhook.triggerType,
      props: webhook.props,
      auth: webhook.connection ? { connectionId: webhook.connection.connectionId } : null,
      store,
      webhookUrl: webhook.webhookUrl,
      secret: webhook.secret,
      registration: webhook.registration,
    });
  }

  // The activation carries on as if the delete had succeeded, and nothing on it tells of the delete; only a retry after its stand-up, which may take the webhook over, ends it.
  private async retire(
    row: RuntimeTriggerActivationEntity,
    webhook: RegisteredWebhook,
    lastError: string,
    refusedKeyRevision: number | null = null,
  ): Promise<string> {
    const em = this.dataSource.manager;
    const ts = now();
    const entry = em.create(TriggerRetiredWebhookEntity, {
      id: newId(),
      workflowId: row.workflowId,
      environmentId: row.environmentId,
      triggerNodeId: row.triggerNodeId,
      webhook,
      lastError: storedReason(lastError),
      refusedKeyRevision,
      createdAt: ts,
      updatedAt: ts,
    });
    await em.save(TriggerRetiredWebhookEntity, entry);
    return entry.id;
  }

  private queueRetries(entries: TriggerRetiredWebhookEntity[]): void {
    const queued = entries.filter((entry) => !this.retrying.has(entry.id));
    if (queued.length === 0) return;
    for (const entry of queued) this.retrying.add(entry.id);
    this.retries = this.retries.then(() => this.retryRetiredWebhooks(queued));
  }

  private async retryRetiredWebhooks(entries: TriggerRetiredWebhookEntity[]): Promise<void> {
    for (const entry of entries) {
      await this.retryRetiredWebhook(entry)
        .catch((err: unknown) =>
          this.logger.warn(`pending webhook delete ${entry.id} was not retried: ${errorMessage(err)}`),
        )
        .finally(() => this.retrying.delete(entry.id));
    }
  }

  // Answers whether its app may take another webhook at its address now.
  private async retryRetiredWebhook(
    entry: TriggerRetiredWebhookEntity,
    standUp: ConnectionRef | null = null,
  ): Promise<boolean> {
    const em = this.dataSource.manager;
    const pending = await em.findOne(TriggerRetiredWebhookEntity, { where: { id: entry.id } });
    if (!pending) return true;
    const retried = await this.deleteFence.deleting(pending.webhook, async () =>
      (await this.registrationHeld(pending.webhook)) ? 'done' : this.retriedDelete(pending, standUp),
    );
    if (retried === 'done') await em.delete(TriggerRetiredWebhookEntity, { id: pending.id });
    return retried !== 'kept';
  }

  // The activation's store now belongs to its successor. What only a later key can delete is asked for again with one, or where a trigger is being set up at its address (#11).
  private async retriedDelete(
    entry: TriggerRetiredWebhookEntity,
    standUp: ConnectionRef | null,
  ): Promise<RetriedDelete> {
    const { webhook } = entry;
    if (await this.waitsForAccount(webhook)) return (await this.deletedAs(entry, standUp)) ? 'done' : 'kept';
    const key = await this.keyRevisionOf(webhook);
    if (standUp === null && key !== null && entry.refusedKeyRevision === key) return 'kept';
    try {
      if (await this.disableWebhook(webhook, new InMemoryStore())) return 'done';
      await this.noteKept(entry, NOT_SAID_DELETED, key);
      return 'not_found';
    } catch (err) {
      if (err instanceof WebhookAccountGoneError) {
        this.abandon(webhook, entry.workflowId, err);
        return 'done';
      }
      this.logger.warn(`retried ${webhookLabel(webhook)} delete failed: ${errorMessage(err)}`);
      await this.noteKept(entry, errorMessage(err), err instanceof WebhookCredentialError ? key : null);
      return 'kept';
    }
  }

  private async noteKept(
    entry: TriggerRetiredWebhookEntity,
    reason: string,
    refusedKeyRevision: number | null,
  ): Promise<void> {
    await this.dataSource.manager.update(
      TriggerRetiredWebhookEntity,
      { id: entry.id },
      { lastError: storedReason(reason), refusedKeyRevision, updatedAt: now() },
    );
  }

  // A stand-up its app refuses at the address of a webhook whose own account isn't active deletes that webhook with its own active account, for the same app, only where the app answers that it deleted it (#11).
  private async deletedAs(
    entry: TriggerRetiredWebhookEntity,
    account: ConnectionRef | null,
  ): Promise<boolean> {
    if (account === null || (await this.statusOf(account)) !== 'active') return false;
    const waits = `${webhookLabel(entry.webhook)} was not deleted with the account standing a trigger up at its address, so it waits for its own`;
    try {
      const deleted = await this.disableWebhook(
        { ...entry.webhook, connection: account },
        new InMemoryStore(),
      );
      if (!deleted) this.logger.warn(`${waits}: the app did not answer that it deleted it`);
      return deleted;
    } catch (err) {
      this.logger.warn(`${waits}: ${errorMessage(err)}`);
      return false;
    }
  }

  // An app that upserts (Typeform's per-URL tag) hands a new registration an old one's handle; deleting it would take the new one down.
  private async registrationHeld(webhook: RegisteredWebhook, exceptActivationId?: string): Promise<boolean> {
    const rows = await rawQuery<{ trigger_type: string; value: unknown }>(
      this.dataSource.manager,
      `SELECT a.trigger_type, s.value
         FROM runtime_activation_store s
         JOIN runtime_trigger_activations a ON a.id = s.activation_id
        WHERE s.key = $1
          AND COALESCE(s.value -> 'registration' ->> 'subscriptionId', s.value ->> 'subscriptionId') = $2
          AND ($3::uuid IS NULL OR s.activation_id <> $3::uuid)`,
      [WEBHOOK_REGISTRATION_KEY, webhook.registration.subscriptionId, exceptActivationId ?? null],
    );
    return rows.some(({ trigger_type, value }) => {
      const registration = webhookRegistrationOf(value);
      const triggerType = registeredWebhookOf(value)?.triggerType ?? trigger_type;
      return registration !== null && sameRegistration(webhook, { triggerType, registration });
    });
  }

  private async forgetRetiredHeldBy(webhook: RegisteredWebhook): Promise<void> {
    const em = this.dataSource.manager;
    const entries = await rawQuery<{ id: string; webhook: RegisteredWebhook }>(
      em,
      `SELECT id, webhook FROM trigger_retired_webhooks WHERE webhook -> 'registration' ->> 'subscriptionId' = $1`,
      [webhook.registration.subscriptionId],
    );
    const held = entries.filter((entry) => sameRegistration(entry.webhook, webhook)).map((entry) => entry.id);
    if (held.length > 0) await em.delete(TriggerRetiredWebhookEntity, { id: In(held) });
  }

  private abandon(webhook: RegisteredWebhook, workflowId: string, err: WebhookAccountGoneError): void {
    this.logger.warn(
      `${webhookLabel(webhook)} of workflow ${workflowId} can never be deleted with the account that registered it ` +
        `(${err.message}), so it is left in the app — delete it there`,
    );
  }

  /** Register a fresh provider subscription pointing at the per-(workflow,env) intake URL. */
  private async registerWebhook(activationId: string, desired: DesiredActivation): Promise<void> {
    const register = (): Promise<void> =>
      this.deleteFence.standUp(() => this.registerWebhookOnce(activationId, desired));
    try {
      await register();
    } catch (err) {
      // An app that refuses a second webhook at one URL (GitHub, Calendly) refuses this one while a pending delete's is there.
      if (!(await this.landPendingDeletesAt(desired))) throw err;
      await register();
    }
  }

  // Whether a pending delete of a webhook at the desired address was there and none is left in the way within the wait, made with the stand-up's account where its own isn't active; other retries are never waited on.
  private async landPendingDeletesAt(desired: DesiredActivation): Promise<boolean> {
    const { webhookUrl } = desired;
    if (!webhookUrl) return false;
    const target = { triggerType: desired.triggerType, webhookUrl };
    const atAddress = async (): Promise<TriggerRetiredWebhookEntity[]> =>
      (
        await this.dataSource.manager.find(TriggerRetiredWebhookEntity, {
          where: { workflowId: desired.key.workflowId },
        })
      ).filter((entry) => sameAddress(entry.webhook, target));
    if ((await atAddress()).length === 0) return false;
    // One already being deleted lands through the fence; the rest are deleted now, so their queued copies find them gone.
    const landing = (async (): Promise<boolean> => {
      await this.deleteFence.landed((webhook) => sameAddress(webhook, target));
      let free = true;
      for (const entry of await atAddress())
        free = (await this.retryRetiredWebhook(entry, desired.connection)) && free;
      return free;
    })();
    return withDeadline(
      landing,
      this.deleteWaitMs,
      () => new Error('a pending delete at this address is still running'),
    ).catch(() => false);
  }

  private async registerWebhookOnce(
    activationId: string,
    desired: DesiredActivation,
  ): Promise<RegisteredWebhook | null> {
    const { webhookUrl } = desired;
    if (!webhookUrl) throw new Error(`No intake URL resolved for ${desired.triggerType}`);
    const store = new DbActivationStore(this.dataSource.manager, activationId);
    const secret = randomBytes(32).toString('hex');
    await store.put(WEBHOOK_SECRET_KEY, secret);
    const registration = await this.sdkWebhooks.enable({
      externalUserId: desired.connection?.ownerUserId ?? '',
      type: desired.triggerType,
      props: desired.props,
      store,
      webhookUrl,
      secret,
      auth: desired.connection ? { connectionId: desired.connection.connectionId } : null,
    });
    if (!registration) return null;
    const webhook: RegisteredWebhook = {
      triggerType: desired.triggerType,
      props: desired.props,
      connection: desired.connection,
      webhookUrl,
      secret,
      registration,
    };
    // `registrationHeld` reads into every one there is: text Postgres can't read would fail it for all of them.
    await store.put(WEBHOOK_REGISTRATION_KEY, whole(webhook));
    await this.forgetRetiredHeldBy(webhook);
    return webhook;
  }

  /**
   * Subscribe a Composio trigger INSTANCE for this activation and persist its id
   * on the row — the intake maps deliveries back through it and teardown deletes it.
   * Both under the account's lock, so a delete under way there lands before the upsert.
   */
  private async subscribeComposio(
    activationId: string,
    desired: DesiredActivation,
    connection: PoolClient,
  ): Promise<void> {
    const scope = await this.platformKeys.scopeForWorkflow(desired.key.workflowId);
    if (!scope || !(await this.composioTriggers.isConfigured(scope))) {
      throw new DomainError(
        'This trigger runs on a managed (Composio) connection, but no Composio API key is set for this workspace — add one in Settings',
      );
    }
    const conn = desired.connection;
    if (!conn) {
      throw new DomainError(
        `The trigger type "${desired.triggerType}" names no app, so no environment's account can serve it`,
      );
    }
    const ref = await this.connections.managedRef(conn.ownerUserId, conn.connectionId);
    if (!ref) throw new DomainError(`Connection ${conn.connectionId} not found`);
    const { connectedAccountId } = ref;
    if (ref.authType !== 'managed' || !connectedAccountId) {
      throw new DomainError(
        'This trigger needs a managed connection — a bring-your-own connection has no Composio subscription rail',
      );
    }
    if (ref.status !== 'active') {
      throw new DomainError(
        "The trigger's connection is not active yet — complete the connect flow, then retry",
      );
    }
    const slug = this.composioTriggers.slugForPublicType(desired.triggerType);
    if (!slug) throw new DomainError(`Malformed Composio trigger type "${desired.triggerType}"`);
    const never = await this.composioTriggers.neverFires(scope, slug, connectedAccountId);
    if (never) {
      const refusal = new DomainError(never.reason);
      throw never.fix === 'version' ? new VersionCannotRun(refusal) : refusal;
    }

    const { instanceId, affected } = await whileNoneIsDeleted(connection, connectedAccountId, async () => {
      const instanceId = await this.composioTriggers.createTriggerInstance(scope, {
        slug,
        connectedAccountId,
        userId: conn.ownerUserId,
        triggerConfig: desired.props,
      });
      const { affected } = await this.dataSource.manager.update(
        RuntimeTriggerActivationEntity,
        { id: activationId },
        { composioTriggerInstanceId: instanceId },
      );
      return { instanceId, affected };
    });
    const at = { scope, connectedAccountId, connection };
    await this.compensateIfOrphaned(at, activationId, instanceId, affected ?? 0);
  }

  /**
   * Delete the instance we just upserted if a concurrent reconcile deleted/paused/unslotted
   * the row under us — but ONLY when no other live activation shares the `ti_…` (Composio
   * dedupes on account+slug+config, so deleting a referenced instance breaks the sibling).
   */
  private async compensateIfOrphaned(
    at: OnComposioAccount,
    activationId: string,
    instanceId: string,
    affected: number,
  ): Promise<void> {
    const row =
      affected > 0
        ? await this.dataSource.manager.findOne(RuntimeTriggerActivationEntity, {
            where: { id: activationId },
          })
        : null;
    const rowHolds = row !== null && !row.paused && row.connectionId !== null;
    if (rowHolds) return; // the row legitimately holds the subscription — nothing to compensate
    if (row) {
      // The row survives but can no longer hold the subscription — drop the resurrected id.
      await this.dataSource.manager.update(
        RuntimeTriggerActivationEntity,
        { id: activationId },
        { composioTriggerInstanceId: null },
      );
    }
    await this.deleteUnlessHeld(at, instanceId).catch((err) =>
      this.logger.warn(`compensating delete of ${instanceId} failed: ${errorMessage(err)}`),
    );
  }

  /** Delete `instanceId` at Composio under its account's lock unless a live activation holds it by now. An account no longer connected has nobody setting up on it. */
  private async deleteUnlessHeld(
    { scope, connectedAccountId, connection }: OnComposioAccount,
    instanceId: string,
  ): Promise<void> {
    const remove = async (): Promise<void> => {
      if (await heldByLiveActivation(this.dataSource.manager, instanceId)) return;
      await this.composioTriggers.deleteTriggerInstance(scope, instanceId);
    };
    await (connectedAccountId ? whileNoneIsSetUp(connection, connectedAccountId, remove) : remove());
  }

  /**
   * Tear down this activation's Composio subscription. REFCOUNTED: activations
   * share a `ti_…`, so delete the instance only when no other activation references it;
   * always clear this row's id (non-null means "holds a live subscription").
   */
  private async unsubscribeComposio(
    { id: activationId, workflowId }: RuntimeTriggerActivationEntity,
    live: MaterializedActivation,
    connection: PoolClient,
  ): Promise<void> {
    // The refcount decision must be ATOMIC across co-subscribers, or two concurrent
    // teardowns each count the other and both skip the delete → the instance leaks. The
    // Composio DELETE stays outside the tx (no network under a row lock).
    const instanceToDelete = await this.dataSource.transaction(async (em) => {
      const row = await em.findOne(RuntimeTriggerActivationEntity, { where: { id: activationId } });
      const instanceId = row?.composioTriggerInstanceId ?? null;
      if (!instanceId) return null; // nothing subscribed
      // Lock every row sharing this instance id so a sibling teardown waits behind us;
      // `id ASC` orders acquisition to avoid an AB/BA deadlock between two teardowns.
      const holders = await em
        .createQueryBuilder(RuntimeTriggerActivationEntity, 'a')
        .setLock('pessimistic_write')
        .where('a.composio_trigger_instance_id = :instanceId', { instanceId })
        .orderBy('a.id', 'ASC')
        .getMany();
      // Drop OUR reference first, inside the lock, so the next sibling becomes the last holder.
      await em.update(
        RuntimeTriggerActivationEntity,
        { id: activationId },
        { composioTriggerInstanceId: null },
      );
      const othersRemain = holders.some((h) => h.id !== activationId);
      return othersRemain ? null : instanceId; // delete only when we were the last holder
    });
    if (!instanceToDelete) return;
    const scope = await this.platformKeys.scopeForWorkflow(workflowId);
    // Without the owning scope's key we cannot delete it, and we do not try — the reaper
    // reports it instead. Dropping our reference above already stopped it firing here.
    if (scope && (await this.composioTriggers.isConfigured(scope))) {
      const ref =
        live.connection &&
        (await this.connections.managedRef(live.connection.ownerUserId, live.connection.connectionId));
      const at = { scope, connectedAccountId: ref?.connectedAccountId ?? null, connection };
      await this.deleteUnlessHeld(at, instanceToDelete).catch((err) =>
        this.logger.warn(
          `delete of ${instanceToDelete} failed, left to the orphan reaper: ${errorMessage(err)}`,
        ),
      );
    }
  }

  // ─── resolution helpers ───

  /** Each trigger node's slot under each env pointer, judged by the run-as slot rule (#18). */
  private async resolveSlots(
    pointers: EnvPointerInput[],
    placeById: ReadonlyMap<string, EnvironmentPlace>,
  ): Promise<SlotReads> {
    const decisions: SlotReads = new Map();
    for (const pointer of pointers) {
      const place = placeById.get(pointer.environmentId);
      if (!place) throw new Error(`No environment ${pointer.environmentId} read for its pointer`);
      const decided = await decideTriggerSlots(
        pointer.ir.nodes,
        () => Promise.resolve(place),
        (app) => this.connections.resolveSlotConnection(pointer.environmentId, app),
      );
      for (const read of decided) {
        decisions.set(triggerKey(pointer.environmentId, read.nodeId), { ...read, place });
      }
    }
    return decisions;
  }

  private webhookUrl(
    key: Pick<ActivationKey, 'workflowId' | 'environmentId'>,
    envName: Map<string, string>,
  ): string {
    const name = envName.get(key.environmentId) ?? key.environmentId;
    return servedWebhookUrl(this.config.get('env', { infer: true }), key.workflowId, name);
  }

  private async loadIrs(versionIds: string[]): Promise<Map<string, WorkflowIR>> {
    const ids = [...new Set(versionIds)];
    const map = new Map<string, WorkflowIR>();
    if (ids.length === 0) return map;
    const rows = await rawQuery<{ id: string; workflow_ir: WorkflowIR | null }>(
      this.dataSource.manager,
      `SELECT id, workflow_ir FROM workflow_versions WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    for (const r of rows) if (r.workflow_ir) map.set(r.id, r.workflow_ir);
    return map;
  }

  private async recordFailure(activationId: string, err: unknown, during: FaultMoment): Promise<void> {
    const refused = await this.keyRefusedIn(err, activationId, during);
    await this.dataSource.transaction(async (em) => {
      const row = await em.findOne(RuntimeTriggerActivationEntity, {
        where: { id: activationId },
        lock: { mode: 'pessimistic_write' },
      });
      // In a pause's place, a renewal's failure would be cleared by the next one that works, and the pause isn't over by that.
      if (!row || (during === 'set_up' && faultOf(row)?.during === 'pause')) return;
      await em.update(
        RuntimeTriggerActivationEntity,
        { id: activationId },
        failedAt(row, refused ?? failureOf(err, during)),
      );
    });
  }

  private async keyRefusedIn(
    err: unknown,
    activationId: string,
    during: FaultMoment,
  ): Promise<Failure | null> {
    if (during !== 'set_up' || credentialRefusal(err) === null) return null;
    const row = await this.dataSource.manager.findOne(RuntimeTriggerActivationEntity, {
      where: { id: activationId },
    });
    return row && refusedKeyFailure(err, during, row, this.connections);
  }
}

// ─── row ⇄ descriptor mapping + small pure helpers ───

function materializedOf(a: MaterializedActivation): MaterializedActivation {
  return {
    kind: a.kind,
    triggerType: a.triggerType,
    props: a.props,
    connection: a.connection,
    paused: a.paused,
    webhookUrl: a.webhookUrl,
    keyRevision: a.keyRevision,
  };
}

// Read before the row is overwritten; a row with nothing recorded is best guessed by its own columns.
function liveOf(row: RuntimeTriggerActivationEntity): MaterializedActivation {
  const actual = actualOf(row);
  return actual.materialized ?? materializedOf(actual);
}

// The props locate the hook in the app (a GitHub hook id exists only under its repository).
function webhookLabel(webhook: RegisteredWebhook): string {
  const where = Object.entries(webhook.props)
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number')
    .map(([key, value]) => `${key} ${String(value)}`)
    .sort((a, b) => a.localeCompare(b));
  const label = `${webhook.triggerType} webhook ${webhook.registration.subscriptionId}`;
  return where.length > 0 ? `${label} (${where.join(', ')})` : label;
}

// A trigger's slot as one reconcile reads it, under the environment's current name.
interface SlotRead extends TriggerSlotDecision {
  place: EnvironmentPlace;
}

type SlotReads = Map<string, SlotRead>;

function triggerKey(environmentId: string, triggerNodeId: string): string {
  return `${environmentId}::${triggerNodeId}`;
}

// A trigger listens as its slot's account while the slot serves it; a live one whose own account only stops being active keeps it, held.
function listensAs(
  read: SlotRead | undefined,
  row: RuntimeTriggerActivationEntity | undefined,
): ConnectionRef | null {
  if (!read) return null;
  const { decision, account } = read;
  if (decision.kind === 'account') {
    return { connectionId: decision.connectionId, ownerUserId: decision.ownerUserId };
  }
  const live = row ? liveConnection(row) : null;
  const same = live !== null && live.connectionId === account?.id && live.ownerUserId === account.ownerUserId;
  return decision.reason === 'inactive_slot' && same ? live : null;
}

// Only a row whose last apply finished has a trigger live; one whose stand-up never finished holds nothing at its app.
function liveConnection(row: RuntimeTriggerActivationEntity): ConnectionRef | null {
  const actual = actualOf(row);
  return applyFinished(actual) ? actual.materialized.connection : null;
}

function refusedBy(
  desired: DesiredActivation,
  slots: SlotReads,
): { read: SlotRead; decision: RunAsRefusal } | null {
  const read = slots.get(triggerKey(desired.key.environmentId, desired.key.triggerNodeId));
  return read?.decision.kind === 'refused' ? { read, decision: read.decision } : null;
}

// Refused, yet listening as an account: listensAs kept the one it was stood up with.
function isHeld(desired: DesiredActivation, slots: SlotReads): boolean {
  return desired.connection !== null && refusedBy(desired, slots) !== null;
}

// Why a trigger its slot holds back starts nothing or can't change: for one held as `held` is live, what it does meanwhile; else the rule's refusal.
function slotReason(
  { read, decision }: { read: SlotRead; decision: RunAsRefusal },
  desired: DesiredActivation,
  held: RuntimeTriggerActivationEntity | null,
): { reason: string; refusedKey?: RefusedKeyMark } {
  const { refusedKey } = decision;
  if (held === null) {
    return {
      reason: storedReason(decision.message),
      ...(refusedKey ? { refusedKey: { ...refusedKey, note: HELD_BACK } } : {}),
    };
  }
  const problem = endedAccount(appName(read.slot.app), read.account?.key);
  const meanwhile = whileHeld(held, desired);
  return {
    reason: storedReason(heldTriggerText(read.place, problem, meanwhile)),
    ...(refusedKey ? { refusedKey: { ...refusedKey, note: heldTriggerEffect(problem, meanwhile) } } : {}),
  };
}

const HELD_BACK = 'This trigger starts no runs.';

// Its slot's refusal as a failure: a trigger that had an account lost it, and one nobody ever gave an account waits for its first.
function slotFailure(
  desired: DesiredActivation,
  slots: SlotReads,
  row: RuntimeTriggerActivationEntity | null,
  held: boolean,
): Failure {
  const refused = refusedBy(desired, slots);
  // resolveSlots judges every trigger heldBackBySlot names, so a held-back one always has the rule's refusal.
  if (!refused) throw new Error(`No slot decision for trigger node ${desired.key.triggerNodeId}`);
  const unfilled = refused.decision.reason === 'empty_slot';
  const had = row !== null && row.triggerType === desired.triggerType && hadAccount(row);
  return {
    during: 'slot',
    cause: unfilled && !had ? 'unassigned' : 'account',
    ...slotReason(refused, desired, held ? row : null),
  };
}

// An earlier release's row says so only by a check or an event of its own.
function hadAccount(row: RuntimeTriggerActivationEntity): boolean {
  const fault = faultOf(row);
  if (row.connectionId !== null || fault?.cause === 'account') return true;
  return fault === null && row.lastPolledAt !== null;
}

// A held trigger fires or polls again only while the version its pointer names holds it as it is live, a webhook at the intake served for it.
function whileHeld(row: RuntimeTriggerActivationEntity, desired: DesiredActivation): WhileHeld {
  if (!holdsTrigger(row, desired)) return 'changes';
  const { kind } = liveOf(row);
  if (!firesWhileHeld(kind)) return 'polls';
  // Composio pauses a trigger whose account has expired.
  if (kind === 'composio_subscription') return 'may_fire';
  return row.webhookUrl === desired.webhookUrl ? 'fires' : 'moves';
}

// A held row keeps what it was stood up as, and records only the version a 'keep' moves it to.
function describeRow(
  row: RuntimeTriggerActivationEntity,
  { desired, cursorAction }: ActivationUpdate,
  held: boolean,
  refusal: Failure | null,
): void {
  // Of an error an earlier release wrote, only how it left the row says that the trigger stood still.
  const stoodStill = heldBackBySlot({ ...actualOf(row), held: row.held }) || !applyFinished(actualOf(row));
  if (hasUnknownError(row) && !stoodStill) Object.assign(row, WORKED);
  if (!held || cursorAction === 'keep') row.versionId = desired.versionId;
  if (!held) {
    row.kind = desired.kind;
    row.triggerType = desired.triggerType;
    row.props = desired.props;
    row.connectionId = desired.connection?.connectionId ?? null;
    row.connectionOwnerUserId = desired.connection?.ownerUserId ?? null;
    row.paused = desired.paused;
    row.webhookUrl = desired.webhookUrl;
    row.keyRevision = desired.keyRevision;
  }
  row.held = held;
  const paused = held && faultOf(row)?.during === 'pause';
  if (refusal) Object.assign(row, failedAt(row, paused ? { ...refusal, during: 'pause' } : refusal));
  else if (desired.paused || !outlivesUpdate(row, cursorAction === 'reset' && !held))
    Object.assign(row, WORKED);
  row.updatedAt = now();
}

// A failed set-up or check stands until another answers it, whatever version is live, and so does an earlier release's error where the trigger is now `setUp`; one put right by another version or account goes with it, and so does a pause of what is set up anew.
function outlivesUpdate(row: RuntimeTriggerActivationEntity, setUp: boolean): boolean {
  const fault = faultOf(row);
  if (fault === null) return setUp;
  if (fault.during === 'pause') return fault.cause === 'refused' && !setUp;
  return fault.cause !== 'version' && (fault.during === 'set_up' || fault.during === 'check');
}

// A row the plan leaves alone is rewritten in place when its slot's answer changes: held, released, or refused in other words.
function restatements(
  plan: ReconcilePlan,
  desired: DesiredActivation[],
  rowByKey: Map<string, RuntimeTriggerActivationEntity>,
  slots: SlotReads,
): ActivationUpdate[] {
  const planned = new Set([
    ...plan.toCreate.map((d) => activationKeyString(d.key)),
    ...plan.toUpdate.map((u) => activationKeyString(u.actual.key)),
  ]);
  return desired.flatMap((d): ActivationUpdate[] => {
    const keyStr = activationKeyString(d.key);
    const row = rowByKey.get(keyStr);
    if (!row || planned.has(keyStr)) return [];
    const held = isHeld(d, slots);
    const refusal = heldBackBySlot({ ...d, held }) ? slotFailure(d, slots, row, held) : null;
    const fault = faultOf(row);
    const restated =
      refusal !== null &&
      (row.lastError !== refusal.reason ||
        fault === null ||
        fault.refused_key?.key_revision !== refusal.refusedKey?.key_revision);
    return restated || row.held !== held ? [{ desired: d, actual: actualOf(row), cursorAction: 'keep' }] : [];
  });
}

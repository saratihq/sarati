import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Pool } from 'pg';
import { In, IsNull } from 'typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { type Principal, signedIn } from '../auth/principal';
import { runBounded } from '../common/bounded';
import { withDeadline } from '../common/deadline';
import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { isRecord } from '../common/json-util';
import { ShuttingDown } from '../common/shutdown-deadline';
import type { EnvConfig } from '../config/env.config';
import type { ListedTriggerInstance } from '../connections/composio.provider';
import { ConnectionsService } from '../connections/connections.service';
import { isIdShape, nameBasedId, newId, now } from '../database/ids';
import { rawMutate, rawQuery } from '../database/raw-query';
import { ComposioWebhookDeliveryEntity } from '../database/entities/composio-webhook-delivery.entity';
import { EnvironmentEntity } from '../database/entities/environment.entity';
import { RuntimeTriggerActivationEntity } from '../database/entities/runtime-trigger-activation.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import { PG_POOL } from '../database/tokens';
import { canonicalEnvName } from '../environments/env-name';
import { isWorkspaceRunLimit, recordedWorkspaceRunLimit } from '../entitlements/run-limits';
import { EnvironmentsService } from '../environments/environments.service';
import { isValueMissing } from '../environments/run-values';
import { deepEqual, type IRNode, type WorkflowIR } from '../ir/models';
import { activationError } from './activation-error';
import { failureOf, refusedKeyFailure, VersionCannotRun } from './activation-failure';
import { type ActivationOutcome, failedAt, faultOf, pauseEnded, WORKED } from './activation-fault';
import {
  type ActivationHealth,
  type ActivationHealthTold,
  type ConnectionWebhook,
  LEFT_OUT_KEY,
  MORE_WAITING_KEY,
  notedHealth,
  REFUSED_CALL_KEY,
  type RefusedCall,
  THROWN_AWAY_KEY,
  type TriggerStanding,
  troubleOf,
  TURNED_AWAY_KEY,
  type WaitingEvents,
} from './activation-health';
import { ifActivationUnlocked, onLockConnection } from './activation-lock';
import { heldByLiveActivation, ifNoneIsSetUp, inTurn, type LockConnection } from './composio-account-lock';
import { ADMISSION_EPOCH_KEY, DbActivationStore, HeldWritesStore } from './activation-store';
import { actualOf, holdsTrigger, triggerOf } from './canvas/activation-row';
import { afterFinding, ComposioPauseService } from './composio-pause.service';
import { type ActivationKind, applyFinished, triggerPropsOf } from './canvas/trigger-activation';
import { firesWhileHeld, heldBackBySlot } from './canvas/trigger-kind';
import { servedWebhookUrl } from './canvas/webhook-url';
import { webhookRegistrationOf } from './registered-webhook';
import { EnvPointersService, PROD_ENV } from '../workflows/env-pointers.service';
import { ComposioTriggerProvider } from '../providers/composio-trigger.provider';
import {
  MANAGED_INTEGRATION_PROVIDER,
  type ManagedIntegrationProvider,
  type PolledEvents,
  type TriggerEvent,
} from '../providers/managed-integration-provider';
import type { ProviderStore } from '../providers/provider-store';
import { SdkPollingProvider } from '../providers/sdk-polling.provider';
import {
  SdkWebhookProvider,
  WEBHOOK_REGISTRATION_KEY,
  WEBHOOK_SECRET_KEY,
} from '../providers/sdk-webhook.provider';
import { AgentStepBus, channelKey } from '../runtime/agent-step-bus';
import type { DagPlan } from '../runtime/dag-plan';
import type { RunResult } from '../runtime/run-plan';
import { RuntimeCompiler } from '../runtime/runtime-compiler';
import {
  type AdmittedRun,
  type IrRunOptions,
  isRunExists,
  type RunDispatchOptions,
  RunsService,
} from '../runs/runs.service';
import { givenUpError } from '../runs/run-failure';
import { isDataRefusal, triggerRefusal } from '../runtime/stored-data';
import { extractChatReply, isContinuedFailure, visitorReply } from '../runtime/terminal-output';
import { isSwitchedOff, switchedOff, switchedOffAtTheDoor } from '../runtime/workflow-switch';
import { SCHEDULE_CURSOR_KEY, countedFrom, dueAt, parseScheduleProps, scheduleHealth } from './schedule';
import {
  CHAT_RUN_TIMEOUT_MS,
  INCOMING_CHAT_PUBLIC,
  INCOMING_WEBHOOK_PUBLIC,
  TriggerCatalogService,
} from './trigger-catalog.service';
import { TriggerSignalsService } from './trigger-signals.service';
import {
  type AppEvent,
  beingChanged,
  isRoomToWaitRefusal,
  type WaitingEvent,
  WaitingEventsService,
} from './waiting-events.service';
import { WebhookSecretsService } from './webhook-secrets.service';
import { verifyWebhookSignature, type WebhookVerification } from './webhook-verify';
import { WorkflowAccessService } from '../workflows/workflow-access.service';
import { ComposioUsageService } from '../platform/composio-usage.service';
import { PlatformKeysService, type PlatformKeyScope } from '../platform/platform-keys.service';

/** One inbound delivery as the public intake sees it (raw bytes + headers required for HMAC verify). */
export interface InboundWebhook {
  body: unknown;
  /** The body's bytes as sent, once any Content-Encoding is undone — what every signature is checked over. */
  rawBody: Buffer;
  headers: Record<string, string>;
}

/** One inbound chat message as the synchronous chat intake sees it. */
export interface InboundChat {
  /** The user's message — the run reads it as `{{trigger.chatInput}}`. */
  chatInput: string;
  /** Conversation key: client-supplied when continuing a thread, else server-minted. */
  sessionId?: string;
  /** Optional client action hint (button id, quick-reply). Surfaces as `{{trigger.action}}`. */
  action?: string;
}

/** The synchronous chat reply the intake returns in the same HTTP response. */
export interface ChatReply {
  runId: string;
  sessionId: string;
  /** The terminal node's output (unknown shape) as a visitor may read it — see {@link visitorReply}. */
  reply: unknown;
}

/** Canvas-trigger ACTIVATION kinds the poll cycle drives. */
const ORCHESTR_SCHEDULE_KIND = 'schedule';
const POLLING_KIND = 'polling';
const REGISTERED_WEBHOOK_KIND = 'registered_webhook';
const HOUR_MS = 3_600_000;
/** One app that answers slowly takes one place of these; each holds a connection of the shared pool of 25 for its lock. */
const APP_CHECKS_AT_ONCE = 5;

interface ActivationTarget {
  wf: WorkflowEntity;
  env: EnvironmentEntity;
  versionId: string;
  ir: WorkflowIR;
}

/** Composio orphan reaper (backstop): run at the sweep cadence, not every poll tick. */
const COMPOSIO_REAP_INTERVAL_MS = 15 * 60_000;
/** How long a claimed `webhook-id` is remembered — must outlast any provider retry window. */
const COMPOSIO_DELIVERY_TTL_DAYS = 7;
/** Prune the delivery ledger at most this often — it is housekeeping, not hot path. */
const COMPOSIO_DELIVERY_PRUNE_INTERVAL_MS = 60 * 60_000;
/** Cap the reaper's best-effort deletes so a slow Composio call can't stall the poll cycle. */
const COMPOSIO_REAP_CONCURRENCY = 5;

/** A webhook's refused calls are noted at most this often while their reason stays the same. */
const REFUSED_CALL_INTERVAL_MS = 60_000;

/** Workspaces whose waiting events are started at once; each holds a connection of the shared pool for the lock of the trigger whose turn it is. */
const WORKSPACES_STARTED_AT_ONCE = 5;
/** How long a check goes on starting events that came after it began: a trigger's queue has to run empty for its next event to start at once, and the polls wait for the check. */
const LATECOMERS_MS = 10_000;
/** Events given up in one look, so a long stop's leave the rest of the check its time. */
const GIVEN_UP_AT_ONCE = 1_000;

/** What became of an app's event: its run is admitted, it waits for room, refused first or behind others, or why it can do neither. */
type Fired = 'admitted' | { waits: DomainError | null } | { error: unknown };

/** What became of a waiting event whose turn it was; `gone` is one that is no more, and past any other but `started` its trigger's turn, its workspace's or the check's is over. */
type Turn = 'started' | 'gone' | 'trigger_over' | 'workspace_full' | 'server_full';

/** The activation a webhook call reached. */
type CalledWebhook = Pick<RuntimeTriggerActivationEntity, 'workflowId' | 'environmentId' | 'triggerNodeId'>;

/**
 * The canvas-trigger FIRE + READ surface: webhook/chat intake, activation
 * poll cycle, trigger catalog, activation health. Reconciliation lives in the reconciler.
 */
@Injectable()
export class TriggersService implements OnModuleInit {
  private readonly logger = new Logger(TriggersService.name);
  /** Orphan-reaper throttle: last wall-clock ms the reaper ran (0 = never). */
  private lastComposioReapAt = 0;
  /** Two-strike grace: instance ids seen orphaned on the PREVIOUS reap pass (see the reaper). */
  private composioOrphanCandidates = new Set<string>();
  private nextComposioOrphanCandidates = new Set<string>();
  /** Delivery-ledger prune throttle: last wall-clock ms the TTL delete ran (0 = never). */
  private lastComposioDeliveryPruneAt = 0;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @Inject(MANAGED_INTEGRATION_PROVIDER) private readonly lifecycle: ManagedIntegrationProvider,
    private readonly sdkWebhooks: SdkWebhookProvider,
    private readonly sdkPolling: SdkPollingProvider,
    private readonly composioTriggers: ComposioTriggerProvider,
    private readonly runs: RunsService,
    private readonly envPointers: EnvPointersService,
    private readonly environments: EnvironmentsService,
    private readonly access: WorkflowAccessService,
    private readonly compiler: RuntimeCompiler,
    private readonly webhookSecrets: WebhookSecretsService,
    private readonly connections: ConnectionsService,
    private readonly agentStepBus: AgentStepBus,
    private readonly triggerCatalog: TriggerCatalogService,
    private readonly platformKeys: PlatformKeysService,
    private readonly composioUsage: ComposioUsageService,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly signals: TriggerSignalsService,
    private readonly pauses: ComposioPauseService,
    private readonly waits: WaitingEventsService,
  ) {}

  onModuleInit(): void {
    this.signals.registerHealth((workflowIds) => this.healthOf(workflowIds));
    this.signals.registerWebhooks((connectionId) => this.webhooksOf(connectionId));
  }

  /** The trigger palette for the client's canvas picker — served verbatim from the one trigger source. */
  async catalog(scope: PlatformKeyScope): Promise<Array<Record<string, unknown>>> {
    return (await this.triggerCatalog.list(scope)).map((row) => row.entry);
  }

  /**
   * Per-`(workflow, env)` webhook intake: resolve the env pointer → PINNED
   * version → its webhook node, and fire ONLY that version. Inert (404) when unpromoted or switched off, which it says.
   */
  fireWorkflowEnvWebhook(
    workflowId: string,
    environmentName: string,
    inbound: InboundWebhook,
  ): Promise<{ runIds: string[]; waiting: number }> {
    return atTheDoor(this.fireWebhook(workflowId, environmentName, inbound));
  }

  private async fireWebhook(
    workflowId: string,
    environmentName: string,
    inbound: InboundWebhook,
  ): Promise<{ runIds: string[]; waiting: number }> {
    const em = this.dataSource.manager;
    if (!isIdShape(workflowId)) throw new DomainError('Webhook not found', 404);
    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    if (!wf) throw new DomainError('Webhook not found', 404);
    const resolved = await this.resolveEnvVersion(em, wf, environmentName);
    if (!resolved) throw new DomainError('Webhook not found', 404);
    const version = await em.findOne(WorkflowVersionEntity, { where: { id: resolved.versionId } });
    const ir = version?.workflowIr as unknown as WorkflowIR | undefined;
    const node = ir ? this.findInboundWebhookNode(ir) : null;
    if (!ir || !node) throw new DomainError('Webhook not found', 404);
    if (wf.switchedOffAt) throw switchedOff(wf.name);

    // A registered-webhook node MUST route to the SDK's handleRequest — the native path
    // below skips its signature verify, envelope transform, and retry dedupe.
    if (this.sdkWebhooks.isRegisteredWebhook(node.node_type)) {
      return this.fireRegisteredWebhookDelivery(wf, resolved, ir, node, inbound);
    }

    // HMAC verification: enforced ONLY when both a verification config and a
    // stored env-scoped secret exist — an unconfigured webhook keeps the unguessable-path model.
    const verification = (node.parameters as { verification?: WebhookVerification } | undefined)
      ?.verification;
    if (verification && (verification.preset || verification.header)) {
      const secret = await this.webhookSecrets.getSecret(workflowId, resolved.environmentId, node.id);
      if (secret && !verifyWebhookSignature(verification, inbound.rawBody, inbound.headers, secret)) {
        throw new DomainError('Invalid webhook signature', 401);
      }
    }

    const trigger = coerceWebhookBody(inbound.body);
    const refusal = triggerRefusal(trigger, this.config.get('env', { infer: true }).maxRequestBodyBytes);
    if (refusal) throw refusal;
    const { environmentId } = resolved;
    const called = environmentId ? { workflowId, environmentId, triggerNodeId: node.id } : null;
    const plan = await this.webhookPlan(wf, ir, called);
    const runId = newId();
    try {
      await this.admitWebhookRun(wf, resolved, plan, trigger, runId);
    } catch (err) {
      throw isValueMissing(err) ? webhookRunFailed(runId) : err;
    }
    await this.acceptedCall(called);
    return { runIds: [runId], waiting: 0 };
  }

  /**
   * The SYNCHRONOUS chat intake: resolves the env pointer → PINNED
   * version → its `orchestr:chat` node, AWAITS the run, and returns the terminal-node
   * output as the reply. Auth is `none` — the unguessable URL is the capability.
   */
  fireWorkflowChat(workflowId: string, environmentName: string, inbound: InboundChat): Promise<ChatReply> {
    return atTheDoor(this.answerChat(workflowId, environmentName, inbound));
  }

  private async answerChat(
    workflowId: string,
    environmentName: string,
    inbound: InboundChat,
  ): Promise<ChatReply> {
    const em = this.dataSource.manager;
    if (!isIdShape(workflowId)) throw new DomainError('Chat workflow not found', 404);
    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    if (!wf) throw new DomainError('Chat workflow not found', 404);
    const resolved = await this.resolveEnvVersion(em, wf, environmentName);
    if (!resolved) throw new DomainError('Chat workflow not found', 404);
    const version = await em.findOne(WorkflowVersionEntity, { where: { id: resolved.versionId } });
    const ir = version?.workflowIr as unknown as WorkflowIR | undefined;
    const chatNode = ir ? this.findChatNode(ir) : null;
    if (!ir || !chatNode) throw new DomainError('Chat workflow not found', 404);
    if (wf.switchedOffAt) throw switchedOff(wf.name);

    const sessionId =
      typeof inbound.sessionId === 'string' && inbound.sessionId.trim() ? inbound.sessionId : newId();
    // The SCOPED live-stream channel — must be built via the shared
    // `channelKey()` from the raw `(workflowId, environmentName)` so publish and subscribe agree.
    const chatChannelKey = channelKey(workflowId, environmentName, sessionId);
    const runId = newId();
    const initialScope = {
      trigger: { chatInput: inbound.chatInput, sessionId, action: inbound.action ?? null },
    };

    // The `finally` close is the single authoritative stream-end signal for the scoped
    // SSE channel — it must fire on every exit (success, error, and timeout alike).
    try {
      const result = await runWithTimeout(
        this.chatResult(ir, {
          externalUserId: wf.userId ?? '',
          runId,
          initialScope,
          workflowId: wf.id,
          workflowVersionId: resolved.versionId,
          source: 'trigger',
          startedBy: null,
          chatChannelKey,
          activeOrgId: wf.orgId,
          ...(resolved.environmentId
            ? { environment: resolved.environment, environmentId: resolved.environmentId, orgId: wf.orgId }
            : {}),
        }),
        CHAT_RUN_TIMEOUT_MS,
        runId,
      );

      const reply = extractChatReply(ir, result);
      if (isContinuedFailure(reply)) throw chatRunFailed(runId);
      return { runId, sessionId, reply: visitorReply(reply) };
    } finally {
      this.agentStepBus.close(chatChannelKey);
    }
  }

  // A visitor is told that a run failed, never why: the reason names steps and what they held (ADR 148).
  private async chatResult(ir: WorkflowIR, opts: IrRunOptions & { runId: string }): Promise<RunResult> {
    let run: AdmittedRun;
    try {
      run = await this.runs.startIr(ir, opts);
    } catch (err) {
      const theVisitorsOwn = isDataRefusal(err) || isWorkspaceRunLimit(err) || isSwitchedOff(err);
      throw err instanceof DomainError && !theVisitorsOwn ? chatRunFailed(opts.runId) : err;
    }
    return run.outcome().catch(() => {
      throw chatRunFailed(opts.runId);
    });
  }

  /**
   * Fire an SDK REGISTERED-webhook delivery: hand the raw request to the SDK's
   * `handleRequest` (verify + transform + dedupe), then fire each surviving event as its own run.
   */
  private async fireRegisteredWebhookDelivery(
    wf: WorkflowEntity,
    resolved: { versionId: string; environmentId: string | null; environment: string },
    ir: WorkflowIR,
    node: IRNode,
    inbound: InboundWebhook,
  ): Promise<{ runIds: string[]; waiting: number }> {
    // The signing secret lives on the env-scoped activation row: no row / paused means we
    // cannot verify, so fail closed (inert 404) rather than fire an unverified body.
    if (!resolved.environmentId) throw new DomainError('Webhook not found', 404);
    const called = { workflowId: wf.id, environmentId: resolved.environmentId, triggerNodeId: node.id };
    const row = await this.dataSource.manager.findOne(RuntimeTriggerActivationEntity, { where: called });
    if (!row || row.paused) throw new DomainError('Webhook not found', 404);
    if (!holdsTrigger(row, triggerOf(ir, row.triggerNodeId)) || (await this.listensAsAnother(row))) {
      this.logger.warn(
        `webhook intake: activation ${row.id} is still to be changed at its app — acked, not fired`,
      );
      return { runIds: [], waiting: 0 };
    }

    const store = new DbActivationStore(this.dataSource.manager, row.id);
    // Read before the secret, so a delivery that secret verifies is named under the setup the secret belongs to.
    const epoch = await store.admissionEpoch();
    const [secret, registration] = await Promise.all([
      store.get<string>(WEBHOOK_SECRET_KEY),
      store.get<unknown>(WEBHOOK_REGISTRATION_KEY).then(webhookRegistrationOf),
    ]);
    // The SDK's dedupe mark lands only once every event's run is admitted, so a delivery that fails is resent whole.
    const delivery = new HeldWritesStore(store);

    let events: unknown[];
    try {
      events = await this.sdkWebhooks.handleRequest({
        externalUserId: row.connectionOwnerUserId ?? wf.userId ?? '',
        type: node.node_type,
        props: triggerPropsOf(node),
        // A held trigger's account isn't active, so nothing is sent with it (#11).
        auth: row.connectionId && !row.held ? { connectionId: row.connectionId } : null,
        store: delivery,
        // Only read by enable/disable (registration), never by verify/transform.
        webhookUrl: '',
        secret: secret ?? '',
        registration: registration ?? undefined,
        request: { headers: inbound.headers, body: inbound.body, rawBody: inbound.rawBody.toString('utf8') },
      });
    } catch (err) {
      throw mapRegisteredWebhookError(err);
    }

    // A delivery can legitimately yield zero events (deduped / handshake / unmatched) or
    // several. Report what actually ran — a minted id for a run nobody dispatched is a lie
    // the caller cannot tell from a real one.
    // An event its trigger keys is run under an id of its own, so a resend admits it once.
    const named = events.map((payload): AppEvent => {
      const key = this.sdkWebhooks.eventKey(node.node_type, payload);
      return { runId: key === null ? newId() : nameBasedId(row.id, epoch, key), payload };
    });
    let plan: DagPlan | undefined;
    const { runIds, waiting, refusal } = await this.admitOrWait(row, named, async (event) => {
      plan ??= await this.webhookPlan(wf, ir, called);
      const trigger = coerceWebhookBody(event.payload);
      return this.admitWebhookRun(wf, resolved, plan, trigger, event.runId, settledForAnApp);
    });
    if (waiting.length === 0) await delivery.commit();
    else await this.letWait(row, waiting, refusal, epoch, (into) => delivery.commit(into));
    if (runIds.length > 0) await this.acceptedCall(called);
    if (waiting.length > 0) await this.noteWait(row.id, refusal);
    return { runIds, waiting: waiting.length };
  }

  // Admits the events in turn until one finds no room or others wait before it; those left are to wait behind it. One no run can store never waits: it is recorded as refused, once there is room.
  private async admitOrWait(
    row: RuntimeTriggerActivationEntity,
    events: readonly AppEvent[],
    admit: (event: AppEvent) => Promise<string>,
  ): Promise<{ runIds: string[]; waiting: AppEvent[]; refusal: DomainError | null }> {
    const runIds: string[] = [];
    const waiting: AppEvent[] = [];
    let refusal: DomainError | null = null;
    let room = events.length === 0 || !this.waits.on || !(await this.waits.any(row.id));
    for (const event of events) {
      if (!room && this.storable(row, event.payload)) {
        waiting.push(event);
        continue;
      }
      try {
        runIds.push(await admit(event));
      } catch (err) {
        if (!this.waits.on || !isWorkspaceRunLimit(err) || !this.storable(row, event.payload)) throw err;
        room = false;
        refusal = err;
        waiting.push(event);
      }
    }
    return { runIds, waiting, refusal };
  }

  private storable(row: Pick<RuntimeTriggerActivationEntity, 'kind'>, payload: unknown): boolean {
    const { maxRequestBodyBytes } = this.config.get('env', { infer: true });
    return triggerRefusal(triggerScopeOf(row, payload), maxRequestBodyBytes) === null;
  }

  // Stores the events to be started once there is room, or refuses them for now as they were `refused`.
  private async letWait(
    row: RuntimeTriggerActivationEntity,
    events: readonly AppEvent[],
    refused: DomainError | null,
    epoch: string | null = null,
    alongside?: (store: DbActivationStore) => Promise<void>,
  ): Promise<void> {
    try {
      if (await this.waits.store(row, events, epoch, alongside)) return;
    } catch (err) {
      if (isRoomToWaitRefusal(err)) await this.noteTurnedAway(row.id);
      throw err;
    }
    await this.noteTurnedAway(row.id);
    throw refused ?? beingChanged();
  }

  // Best-effort: the app is told to send the event again either way.
  private async noteTurnedAway(activationId: string): Promise<void> {
    await this.waits
      .noteTurnedAway(activationId)
      .catch((err: unknown) =>
        this.logger.warn(
          `activation ${activationId}: an event turned away was not noted: ${errorMessage(err)}`,
        ),
      );
  }

  // Best-effort: says on the trigger what its events wait for, while nothing else is wrong with it.
  private async noteWait(activationId: string, refusal: DomainError | null): Promise<void> {
    await this.writeOverAsRead(activationId, (current) =>
      heldBack(current) || !refusal
        ? null
        : { lastPolledAt: current.lastPolledAt, ...outcomeOfWait(current, refusal) },
    ).catch((err: unknown) =>
      this.logger.warn(`activation ${activationId}: its wait was not recorded: ${errorMessage(err)}`),
    );
  }

  /**
   * The GENERIC Composio trigger intake — one endpoint for every projected
   * trigger type: verify the signature, map `metadata.trigger_id` → the live activation(s)
   * subscribed to that instance, and fire each one (Composio shares a `ti_…` across holders).
   */
  async fireComposioDelivery(
    inbound: InboundWebhook,
  ): Promise<{ fired: number; waiting?: number; duplicate?: boolean }> {
    const triggerId = composioDeliveryTriggerId(inbound.body);
    if (!triggerId) throw new DomainError('Composio delivery is missing metadata.trigger_id', 400);

    // Who this delivery is FOR has to be decided before it can be verified, because the secret
    // is per scope now. Reading the (still unverified) trigger id only NARROWS which secrets are
    // tried — a forged id cannot produce a valid signature, so this weakens nothing.
    const rows = await this.dataSource.manager.find(RuntimeTriggerActivationEntity, {
      where: { composioTriggerInstanceId: triggerId, paused: false },
    });
    if (rows.length === 0) {
      // A subscription with no live holder (stale delivery / pre-persist race) — ack, don't fire.
      // This also subsumes the old edition gate: nothing subscribed can never fire.
      this.logger.warn(`composio intake: no live activation for trigger instance ${triggerId}`);
      return { fired: 0 };
    }

    // Composio shares a `ti_…` across holders, so candidates can span scopes. Each scope is
    // verified against ITS OWN secret and only the ones that verify may fire — an unmatched or
    // secret-less scope is dropped, never processed on the assumption it is probably fine.
    const verifiedRows = await this.verifiedComposioHolders(inbound, rows);
    if (verifiedRows.length === 0) {
      this.logger.warn(`composio intake: rejected a delivery for ${triggerId} — unverified`);
      throw new DomainError('Invalid webhook signature', 401);
    }

    // Inbound idempotency: delivery is at-least-once, so claim the id before firing.
    // Deliberately AFTER verification — an unverified delivery must not burn a genuine one's id.
    const webhookId = inbound.headers['webhook-id'];
    const claim = await this.claimComposioDelivery(webhookId, triggerId);
    if (claim === 'duplicate') return { fired: 0, duplicate: true };
    if (claim === 'new') await this.countComposioDelivery(verifiedRows);

    const payload = composioDeliveryPayload(inbound.body);
    const deliveryAccountId = composioDeliveryAccountId(inbound.body);
    let fired = 0;
    let waiting = 0;
    let refused: DomainError | null = null;
    for (const row of verifiedRows) {
      try {
        const became = await this.fireComposioActivation(row, payload, deliveryAccountId, webhookId ?? null);
        if (became === 'admitted') fired += 1;
        if (became === 'waits') waiting += 1;
      } catch (err) {
        // One workspace with no room holds back only its own run: every other holder still fires.
        if (!isWorkspaceRunLimit(err) && !isRoomToWaitRefusal(err)) throw err;
        refused ??= err;
      }
    }
    // Neither admitted nor stored, so its resend admits the holders refused here, each under its own id, and none twice.
    if (refused) throw refused;
    if (webhookId) {
      await this.dataSource.manager.update(
        ComposioWebhookDeliveryEntity,
        { webhookId, admittedAt: IsNull() },
        { admittedAt: now() },
      );
    }
    return { fired, ...(waiting > 0 && { waiting }) };
  }

  /** The candidate activations whose OWN scope verifies this delivery; fails closed per scope. */
  private async verifiedComposioHolders(
    inbound: InboundWebhook,
    rows: RuntimeTriggerActivationEntity[],
  ): Promise<RuntimeTriggerActivationEntity[]> {
    const decided = new Map<string, boolean>();
    const verified: RuntimeTriggerActivationEntity[] = [];
    for (const row of rows) {
      const scope = await this.platformKeys.scopeForWorkflow(row.workflowId);
      if (!scope) continue;
      const key = this.platformKeys.composioPartition(scope);
      let ok = decided.get(key);
      if (ok === undefined) {
        const result = await this.composioTriggers.verifyWebhook(scope, inbound.rawBody, inbound.headers);
        ok = result.ok;
        decided.set(key, ok);
      }
      if (ok) verified.push(row);
    }
    return verified;
  }

  /** Each person whose account a verified delivery came for has one more trigger event this month; best-effort, never fails the intake. */
  private async countComposioDelivery(rows: RuntimeTriggerActivationEntity[]): Promise<void> {
    const owners = [
      ...new Set(rows.flatMap((row) => (row.connectionOwnerUserId ? [row.connectionOwnerUserId] : []))),
    ];
    await this.composioUsage
      .countTriggerEvent(owners)
      .catch((err: unknown) =>
        this.logger.warn(`composio intake: trigger events not counted: ${errorMessage(err)}`),
      );
  }

  /** Claim a delivery id — the insert IS the lock: `new` for the first claim, `readmit` while a claim's runs are not all admitted, else `duplicate`. No id → `new` (fail open). */
  private async claimComposioDelivery(
    webhookId: string | undefined,
    triggerId: string,
  ): Promise<'new' | 'readmit' | 'duplicate'> {
    if (!webhookId) {
      this.logger.warn('composio intake: delivery has no webhook-id — cannot dedupe, firing anyway');
      return 'new';
    }
    const result = await this.dataSource.manager
      .createQueryBuilder()
      .insert()
      .into(ComposioWebhookDeliveryEntity)
      // Unadmitted until its runs are: the column's default is for a claim an earlier release makes, which fires as it claims.
      .values({ webhookId, triggerId, receivedAt: now(), admittedAt: null })
      .orIgnore() // ON CONFLICT DO NOTHING — the loser of the race gets 0 rows.
      // RETURNING is required — without it `raw` is always [] and everything reads as a duplicate.
      .returning('webhook_id')
      .execute();
    if ((result.raw as unknown[] | undefined)?.length === 1) {
      await this.pruneComposioDeliveries();
      return 'new';
    }
    const claim = await this.dataSource.manager.findOne(ComposioWebhookDeliveryEntity, {
      where: { webhookId },
    });
    if (claim?.admittedAt) {
      this.logger.log(`composio intake: duplicate delivery ${webhookId} (${triggerId}) — acked, not fired`);
      return 'duplicate';
    }
    // Its claim's runs are not all admitted yet: each is admitted again under its own id, so none runs twice.
    this.logger.log(
      `composio intake: delivery ${webhookId} (${triggerId}) is not admitted yet — admitting its runs`,
    );
    return 'readmit';
  }

  /** TTL-prune the ledger. Throttled, best-effort — housekeeping must never fail an intake. */
  private async pruneComposioDeliveries(): Promise<void> {
    const nowMs = Date.now();
    if (nowMs - this.lastComposioDeliveryPruneAt < COMPOSIO_DELIVERY_PRUNE_INTERVAL_MS) return;
    this.lastComposioDeliveryPruneAt = nowMs;
    try {
      await this.dataSource.manager
        .createQueryBuilder()
        .delete()
        .from(ComposioWebhookDeliveryEntity)
        .where(`received_at < now() - interval '${COMPOSIO_DELIVERY_TTL_DAYS} days'`)
        .execute();
    } catch (err) {
      this.logger.warn(`composio delivery-ledger prune failed (non-fatal): ${errorMessage(err)}`);
    }
  }

  /**
   * Fire ONE activation for a verified Composio delivery, answering once its run is admitted or its event stored to wait for room; one
   * whose run or version could not be read or admitted throws. A fire that fails otherwise is logged, and lands on `last_error` unless the row is held back, whose reason stands.
   */
  private async fireComposioActivation(
    row: RuntimeTriggerActivationEntity,
    payload: unknown,
    deliveryAccountId: string | null,
    webhookId: string | null,
  ): Promise<'admitted' | 'waits' | null> {
    // Defense in depth: never fire another connected account's event as this owner.
    if (deliveryAccountId && !(await this.activationAccountMatches(row, deliveryAccountId))) {
      this.logger.warn(
        `composio intake: activation ${row.id} connected-account mismatch (delivery ${deliveryAccountId}) — skipped`,
      );
      return null;
    }
    const fired = await this.startComposioRun(row, payload, webhookId);
    if (fired === null) return null;
    const error = typeof fired === 'object' && 'error' in fired ? fired.error : null;
    const refused = isWorkspaceRunLimit(error) || isRoomToWaitRefusal(error) ? error : null;
    try {
      await this.writeOverAsRead(row.id, (current) => ({
        lastPolledAt: now(),
        ...(heldBack(current) ? pauseEnded(current) : outcomeOfEvent(current, fired)),
      }));
    } catch (err) {
      this.logger.warn(
        `composio intake: activation ${row.id}: its fire was not recorded: ${errorMessage(err)}`,
      );
    }
    if (refused) throw refused;
    if (fired === 'admitted') return fired;
    return 'waits' in fired ? 'waits' : null;
  }

  // Admits a run of the version the activation's environment points at, or lets the event wait for room; null when that version doesn't hold the trigger.
  private async startComposioRun(
    row: RuntimeTriggerActivationEntity,
    payload: unknown,
    webhookId: string | null,
  ): Promise<Fired | null> {
    const target = await this.pointedTarget(row);
    if ('missing' in target) return this.notFired(row, new Error(target.missing));
    if (!holdsTrigger(row, triggerOf(target.ir, row.triggerNodeId))) {
      this.logger.warn(
        `composio intake: activation ${row.id} is still to be changed at Composio — acked, not fired`,
      );
      return null;
    }
    // One run per activation per delivery, so a resend admits each exactly once.
    const event = { runId: webhookId ? nameBasedId(row.id, webhookId) : newId(), payload };
    try {
      const { waiting, refusal } = await this.admitOrWait(row, [event], async ({ runId }) => {
        await this.admitActivationRun(row, target, this.planOf(target), runId, payload);
        return runId;
      });
      if (waiting.length === 0) return 'admitted';
      await this.letWait(row, waiting, refusal);
      return { waits: refusal };
    } catch (error) {
      if (isSwitchedOff(error)) return null;
      const refused = isWorkspaceRunLimit(error) || isRoomToWaitRefusal(error);
      if (!refused && !(error instanceof VersionCannotRun)) throw error;
      return this.notFired(row, error);
    }
  }

  private notFired(row: RuntimeTriggerActivationEntity, error: unknown): { error: unknown } {
    this.logger.warn(`composio intake: activation ${row.id} did not fire: ${errorMessage(error)}`);
    return { error };
  }

  /**
   * Does the delivery's Composio connected account match the one this activation subscribed
   * under? Returns `true` when the account can't be resolved — that can't PROVE a mismatch.
   */
  private async activationAccountMatches(
    row: RuntimeTriggerActivationEntity,
    deliveryAccountId: string,
  ): Promise<boolean> {
    if (!row.connectionId || !row.connectionOwnerUserId) return true; // no account to check
    const ref = await this.connections.managedRef(row.connectionOwnerUserId, row.connectionId);
    const account = ref?.connectedAccountId ?? null;
    return account === null || account === deliveryAccountId;
  }

  /** One look at every schedule, apart from the app triggers' so that no app stands in front of a clock. Never throws. */
  checkSchedules(signal?: AbortSignal): Promise<void> {
    return this.runActivationPollCycle(ORCHESTR_SCHEDULE_KIND, 1, signal);
  }

  /** One look at what apps sent that waits for room, then at every app trigger that is polled, a few at a time, and at what Composio still holds for none. Never throws. */
  async checkAppTriggers(signal?: AbortSignal): Promise<void> {
    await this.startWaitingEvents(signal);
    await this.runActivationPollCycle(POLLING_KIND, APP_CHECKS_AT_ONCE, signal);
    // Orphan reaper — throttled to the sweep cadence, never throws.
    if (!signal?.aborted && Date.now() - this.lastComposioReapAt >= COMPOSIO_REAP_INTERVAL_MS) {
      this.lastComposioReapAt = Date.now();
      await this.reapOrphanedComposioSubscriptions(signal).catch((err) =>
        this.logger.warn(`composio orphan reaper failed: ${errorMessage(err)}`),
      );
    }
  }

  /** Gives up the events that waited their longest, then starts the others, the oldest of each workspace first, for as long as there is room; once `signal` aborts it starts no other. Never throws. */
  private async startWaitingEvents(signal: AbortSignal | undefined): Promise<void> {
    if (!this.waits.on) return;
    try {
      const since = new Date(Date.now() - this.waits.longestHours * HOUR_MS);
      await this.giveUpEvents(since, signal);
      const latecomersUntil = performance.now() + LATECOMERS_MS;
      let serverFull = false;
      await runBounded(await this.waits.workspaces(), WORKSPACES_STARTED_AT_ONCE, async ({ orgId, last }) => {
        const over = new Set<string>();
        while (!serverFull && !signal?.aborted) {
          const event = await this.waits.oldestOf(orgId, since, over);
          if (!event || (event.seq > last && performance.now() >= latecomersUntil)) return;
          const turn = await this.turnOf(event);
          if (turn === 'server_full') serverFull = true;
          if (turn === 'workspace_full') return;
          if (turn === 'trigger_over') over.add(event.activationId);
        }
      });
    } catch (err) {
      this.logger.error(`the events waiting for room were not all started: ${errorMessage(err)}`);
    }
  }

  // An event whose start goes wrong keeps its mark, and its trigger's others wait behind it for the next check.
  private async turnOf(event: WaitingEvent): Promise<Turn> {
    const { activationId, runId } = event;
    try {
      const turn = await ifActivationUnlocked(this.pool, activationId, () => this.startWaitingEvent(event));
      return turn ?? 'trigger_over';
    } catch (err) {
      this.logger.warn(
        `activation ${activationId}: the event waiting as run ${runId} did not start: ${errorMessage(err)}`,
      );
      if (!(err instanceof ShuttingDown)) await this.noteStartFailed(activationId, err);
      return 'trigger_over';
    }
  }

  private async noteStartFailed(activationId: string, err: unknown): Promise<void> {
    await this.writeOverAsRead(activationId, (current) =>
      ofEvents(current)
        ? { lastPolledAt: current.lastPolledAt, ...failedAt(current, failureOf(err, 'event')) }
        : null,
    ).catch((noteErr: unknown) =>
      this.logger.warn(`activation ${activationId}: that was not recorded: ${errorMessage(noteErr)}`),
    );
  }

  private async startWaitingEvent(event: WaitingEvent): Promise<Turn> {
    const { activationId, runId } = event;
    const row = await this.dataSource.manager.findOne(RuntimeTriggerActivationEntity, {
      where: { id: activationId },
    });
    if (!row) return 'gone';
    if (row.paused || !applyFinished(actualOf(row))) return 'trigger_over';
    const store = new DbActivationStore(this.dataSource.manager, row.id);
    if (event.epoch === null || event.epoch !== (await store.get<string>(ADMISSION_EPOCH_KEY))) {
      // The trigger was set up anew by a release that knows of no waiting events, and may have been changed.
      await this.waits.throwAwayStale(row.id);
      await this.endWait(row.id);
      return 'gone';
    }
    const target = await this.pointedTarget(row);
    if ('missing' in target || !holdsTrigger(row, triggerOf(target.ir, row.triggerNodeId)))
      return 'trigger_over';
    if (await this.listensAsAnother(row)) return 'trigger_over';
    const plan = this.planOf(target);
    if (await this.startedAsAnother(event, row, target)) {
      await this.waits.remove(runId);
      return 'gone';
    }
    const marked = await this.waits.mark(runId, ownerOf(row, target));
    if (!marked) return 'gone';
    try {
      await this.admitWaiting(row, target, plan, { runId, payload: marked.payload });
    } catch (err) {
      if (isSwitchedOff(err)) return 'trigger_over';
      if (!isWorkspaceRunLimit(err)) throw err;
      await this.waits.unmark(runId);
      await this.noteWait(row.id, err);
      return turnEndedBy(err);
    }
    await this.waits.remove(runId);
    await this.endWait(row.id, 'started');
    return 'started';
  }

  // Marked before a stop, as another account than its trigger has now: its run is under that one's name, if it was recorded.
  private async startedAsAnother(
    { runId, startingAt, startingAs }: WaitingEvent,
    row: RuntimeTriggerActivationEntity,
    target: ActivationTarget,
  ): Promise<boolean> {
    if (!startingAt || (startingAs ?? '') === ownerOf(row, target)) return false;
    return this.runs.holdsRun(startingAs ?? '', runId);
  }

  private async admitWaiting(
    row: RuntimeTriggerActivationEntity,
    target: ActivationTarget,
    plan: DagPlan,
    { runId, payload }: AppEvent,
  ): Promise<void> {
    if (row.kind === REGISTERED_WEBHOOK_KIND) {
      const at = { versionId: target.versionId, environmentId: target.env.id, environment: target.env.name };
      await this.admitWebhookRun(target.wf, at, plan, coerceWebhookBody(payload), runId, settledForAnApp);
      return;
    }
    await this.admitActivationRun(row, target, plan, runId, payload);
  }

  // Once nothing waits for the trigger any more, takes back what its waiting events were said to wait for, and once one `started` whatever else they had failed for.
  private async endWait(activationId: string, started?: 'started'): Promise<void> {
    if (await this.waits.any(activationId)) return;
    await this.writeOverAsRead(activationId, (current) => {
      const fault = faultOf(current);
      if (fault?.during !== 'event' || (!started && fault.cause !== 'no_room')) return null;
      return { lastPolledAt: current.lastPolledAt, ...WORKED };
    });
  }

  // What waited its longest is recorded as a failed run, unless its run was started, or may have been so long ago that it is deleted by now.
  private async giveUpEvents(cameBefore: Date, signal: AbortSignal | undefined): Promise<void> {
    for (const event of await this.waits.cameBefore(cameBefore, GIVEN_UP_AT_ONCE)) {
      if (signal?.aborted) return;
      try {
        await this.giveUp(event);
      } catch (err) {
        this.logger.warn(
          `activation ${event.activationId}: the event waiting as run ${event.runId} was not given up: ${errorMessage(err)}`,
        );
      }
    }
  }

  private async giveUp(event: WaitingEvent): Promise<void> {
    const keptMs = this.config.get('env', { infer: true }).runHistoryMaxAgeHours * HOUR_MS;
    const { runId, activationId, receivedAt, startingAt, startingAs } = event;
    const row = await this.dataSource.manager.findOne(RuntimeTriggerActivationEntity, {
      where: { id: activationId },
    });
    if (!row) return;
    const started = startingAt !== null && (await this.runs.holdsRun(startingAs ?? '', runId));
    const maybeDeleted = startingAt !== null && keptMs > 0 && Date.now() - startingAt.getTime() > keptMs;
    if (!started && !maybeDeleted) {
      const em = this.dataSource.manager;
      const wf = await em.findOneByOrFail(WorkflowEntity, { id: row.workflowId });
      const env = await em.findOneByOrFail(EnvironmentEntity, { id: row.environmentId });
      const versionId = await this.envPointers.resolveVersionIdForEnv(em, wf, env);
      const hook = row.kind === REGISTERED_WEBHOOK_KIND;
      await this.runs.recordGivenUp(
        {
          externalUserId: ownerOf(row, { wf }),
          runId,
          workflowId: wf.id,
          workflowVersionId: versionId,
          source: hook ? 'webhook' : 'trigger',
          startedBy: null,
          environment: env.name,
          environmentId: env.id,
          orgId: wf.orgId,
        },
        givenUpError(this.waits.longestHours, receivedAt),
      );
    }
    await this.waits.remove(runId);
    await this.endWait(activationId);
  }

  /** One check of each enabled activation of `kind`, admitting the runs of the due ones and waiting for none; once `signal` aborts it admits nothing more. Never throws. */
  private async runActivationPollCycle(
    kind: ActivationKind,
    atOnce: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    try {
      const rows = await this.dataSource.manager.find(RuntimeTriggerActivationEntity, {
        where: { kind, paused: false },
      });
      let events = 0;
      await runBounded(rows, atOnce, async (row) => {
        if (signal?.aborted) return;
        const admitted = await this.pollActivation(row, signal);
        events += admitted;
      });
      if (rows.length > 0) {
        this.logger.log(`${kind} check: ${rows.length} activation(s), ${events} event(s)`);
      }
    } catch (err) {
      this.logger.error(`${kind} check failed: ${errorMessage(err)}`);
    }
  }

  /**
   * Delete every live Composio trigger instance on an account this install connected that no live activation
   * references; another install's, or a person's own code's, is spared only on an account this install didn't connect.
   * TWO-STRIKE grace: only an instance seen orphaned on the previous pass too is reaped, under its account's
   * lock, so none is that somebody is just setting up. Once `signal` aborts it starts no other delete.
   */
  async reapOrphanedComposioSubscriptions(signal?: AbortSignal): Promise<void> {
    // Once per Composio PROJECT: each is addressed by its own key, and we never try to delete
    // an instance we do not hold the key for.
    this.nextComposioOrphanCandidates = new Set();
    for (const scope of await this.composioProjects()) {
      await this.reapScope(scope, signal);
    }
    this.composioOrphanCandidates = this.nextComposioOrphanCandidates;
  }

  /** One scope per Composio project a live subscription sits in — the reaper's unit of work. */
  private async composioProjects(): Promise<PlatformKeyScope[]> {
    const rows: Array<{ user_id: string | null; org_id: string | null }> = await this.dataSource.query(
      `SELECT DISTINCT w.user_id, w.org_id
         FROM runtime_trigger_activations a
         JOIN workflows w ON w.id = a.workflow_id
        WHERE a.composio_trigger_instance_id IS NOT NULL AND a.paused = false`,
    );
    const byProject = new Map<string, PlatformKeyScope>();
    for (const row of rows) {
      const scope = await this.platformKeys.scopeForOwners(row.user_id, row.org_id);
      if (scope) byProject.set(this.platformKeys.composioPartition(scope), scope);
    }
    return [...byProject.values()];
  }

  private async reapScope(scope: PlatformKeyScope, signal: AbortSignal | undefined): Promise<void> {
    const listedAt = now();
    const live = await this.composioTriggers.listInstances(scope);
    if (!live?.length) return;
    const held = await this.connections.heldComposioAccounts();
    const ours = live
      .filter((instance) => instance.connectedAccountId !== null && held.has(instance.connectedAccountId))
      .map((instance) => instance.id);
    if (ours.length === 0) return;
    const rows = await this.dataSource.manager.find(RuntimeTriggerActivationEntity, {
      where: { composioTriggerInstanceId: In(ours), paused: false },
    });
    const referenced = new Set<string>();
    for (const row of rows) if (row.composioTriggerInstanceId) referenced.add(row.composioTriggerInstanceId);
    await this.notePauses(scope, live, rows, listedAt, signal);
    const orphans = ours.filter((id) => !referenced.has(id));
    const priorCandidates = this.composioOrphanCandidates;
    for (const id of orphans) this.nextComposioOrphanCandidates.add(id);
    const toReap = new Set(orphans.filter((id) => priorCandidates.has(id)));
    if (toReap.size === 0) return;
    const byAccount = new Map<string, string[]>();
    for (const { id, connectedAccountId: account } of live) {
      if (account === null || !toReap.has(id)) continue;
      const ids = byAccount.get(account);
      if (ids) ids.push(id);
      else byAccount.set(account, [id]);
    }
    let reaped = 0;
    // One database connection holds every account's lock, however many deletes are at Composio.
    await onLockConnection(this.pool, 'The clean-up of Composio triggers', (connection) => {
      const shared = inTurn(connection);
      return runBounded([...byAccount], COMPOSIO_REAP_CONCURRENCY, async ([account, ids]) => {
        const deleted = await this.reapOnAccount(scope, account, ids, shared, signal);
        reaped += deleted;
      });
    });
    if (reaped > 0) this.logger.log(`composio orphan reaper: deleted ${reaped} orphaned trigger instance(s)`);
  }

  /** Record on each of `rows` whether Composio, by its list `live` read at `listedAt`, paused its trigger or runs it again. Never throws. */
  private async notePauses(
    scope: PlatformKeyScope,
    live: readonly ListedTriggerInstance[],
    rows: readonly RuntimeTriggerActivationEntity[],
    listedAt: Date,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    try {
      const project = this.platformKeys.composioPartition(scope);
      const found = await this.pauses.findings(project, live, rows, signal);
      const causes = new Map(live.map(({ id, pause }) => [id, pause?.cause]));
      for (const { id, workflowId, held, composioTriggerInstanceId: instance } of rows) {
        const finding = found.get(id);
        if (signal?.aborted) return;
        if (!finding || !instance) continue;
        // The account's new state holds the trigger, by a queued reconcile that may not have run yet.
        if (finding === 'account_ended' && !held) await this.signals.reconcileNow(workflowId);
        const noted = await this.writeOverAsRead(id, (current) => {
          if (current.paused || current.composioTriggerInstanceId !== instance) return null;
          const outcome = afterFinding(current, finding, listedAt, heldBack(current));
          return outcome && { lastPolledAt: current.lastPolledAt, ...outcome };
        });
        if (!noted) continue;
        const said =
          finding === 'running' ? 'runs again' : `is paused (${causes.get(instance) ?? 'no cause'})`;
        this.logger.warn(`activation ${id}: its trigger ${instance} at Composio ${said}`);
      }
    } catch (err) {
      this.logger.warn(`the triggers Composio paused were not looked at: ${errorMessage(err)}`);
    }
  }

  /** Delete the orphans `ids` of one Composio account in turn, letting go of it in between, and answer how many; an account somebody is setting up on is left for the next pass. Never throws. */
  private async reapOnAccount(
    scope: PlatformKeyScope,
    account: string,
    ids: readonly string[],
    connection: LockConnection,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    let reaped = 0;
    for (const id of ids) {
      if (signal?.aborted) break;
      try {
        const deleted = await ifNoneIsSetUp(connection, account, async () => {
          if (await heldByLiveActivation(this.dataSource.manager, id)) return false;
          await this.composioTriggers.deleteTriggerInstance(scope, id);
          return true;
        });
        if (deleted === null) break;
        if (deleted) reaped += 1;
      } catch (err) {
        this.logger.warn(`composio orphan reaper: delete ${id} failed: ${errorMessage(err)}`);
      }
    }
    return reaped;
  }

  /** Fire one due activation (schedule/polling), answering how many runs it admitted. Compile/resolve failures land on its `last_error`. */
  private async pollActivation(
    loaded: RuntimeTriggerActivationEntity,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    // A reconcile holding the lock is changing this activation; the next cycle polls what it leaves.
    const admitted = await ifActivationUnlocked(this.pool, loaded.id, async () => {
      const row = await this.dataSource.manager.findOne(RuntimeTriggerActivationEntity, {
        where: { id: loaded.id },
      });
      // Removed or changed since the cycle loaded it, or not stood up as it reads: its store is not this row's.
      if (!row || !sameLiveTrigger(row, loaded) || !applyFinished(actualOf(row))) return null;
      // Held back by its slot: nothing is stood up or polled, and `last_error` keeps the slot rule's refusal.
      if (heldBack(row)) return null;
      return this.pollLockedActivation(row, signal);
    }).catch((err: unknown) => {
      this.logger.warn(`activation ${loaded.id}: not polled this cycle: ${errorMessage(err)}`);
      return null;
    });
    return admitted ?? 0;
  }

  private async pollLockedActivation(
    row: RuntimeTriggerActivationEntity,
    signal: AbortSignal | undefined,
  ): Promise<number | null> {
    const em = this.dataSource.manager;
    try {
      const target = await this.resolveActivationTarget(row);
      // A pointer moved and its reconcile has yet to run: the live version does not hold this trigger.
      if (!holdsTrigger(row, triggerOf(target.ir, row.triggerNodeId))) return null;
      const plan = this.planOf(target);
      const activationStore = new DbActivationStore(this.dataSource.manager, row.id);
      // Minted straight to the store, so the poll after a failed one names its runs alike.
      const epoch = await activationStore.admissionEpoch();
      // The cursor moves only once every event's run is admitted, so a poll that fails part-way yields them again, each run admitted once.
      const store = new HeldWritesStore(activationStore);
      const { events, more, leftOutAfter } = await this.pollableEvents(row, store, target.wf);
      // Asked once the app has answered, so a key replaced while it did is seen too.
      if (await this.listensAsAnother(row)) return null;
      for (const event of events) {
        if (signal?.aborted) throw new ShuttingDown();
        await this.admitActivationRun(
          row,
          target,
          plan,
          nameBasedId(row.id, epoch, event.key),
          event.payload,
        );
      }
      // The last write, so the epoch moves only with the cursor: a key the trigger later yields again names a new run. While more wait it stays: a poll that failed may have admitted one of them.
      if (events.length > 0 && !more) await store.put(ADMISSION_EPOCH_KEY, newId());
      const polledAt = now();
      if (more) await store.put(MORE_WAITING_KEY, polledAt.toISOString());
      if (leftOutAfter) await store.put(LEFT_OUT_KEY, { at: polledAt.toISOString(), after: leftOutAfter });
      await store.commit();
      await em.update(RuntimeTriggerActivationEntity, { id: row.id }, { lastPolledAt: polledAt, ...WORKED });
      return events.length;
    } catch (err) {
      // A stop leaves the activation as it was, its cursor unmoved, for the next boot to poll.
      if (err instanceof ShuttingDown) throw err;
      // Switched off while it was checked: nothing is wrong with it, and switching on sets it up from then.
      if (isSwitchedOff(err)) return null;
      const at = now();
      const failure =
        (await refusedKeyFailure(err, 'check', row, this.connections)) ?? failureOf(err, 'check');
      await em.update(
        RuntimeTriggerActivationEntity,
        { id: row.id },
        { lastPolledAt: at, ...failedAt(row, failure, at) },
      );
      return null;
    }
  }

  // A key of another account took the place of its connection's, and its reconcile has yet to run: what it hears is still the old account's (#11).
  private async listensAsAnother(
    row: Pick<RuntimeTriggerActivationEntity, 'connectionId' | 'keyRevision'>,
  ): Promise<boolean> {
    if (!row.connectionId) return false;
    const revisions = (await this.connections.keyRevisionsOf([row.connectionId])).get(row.connectionId);
    return revisions !== undefined && row.keyRevision < revisions.account;
  }

  private planOf({ ir, wf }: ActivationTarget): DagPlan {
    try {
      return this.compiler.compile(ir, wf.id);
    } catch (err) {
      throw new VersionCannotRun(err);
    }
  }

  // Admits a run an activation's trigger fired, of the version its environment points at; its outcome lands on the run.
  private admitActivationRun(
    row: RuntimeTriggerActivationEntity,
    { wf, env, versionId }: ActivationTarget,
    plan: DagPlan,
    runId: string,
    payload: unknown,
  ): Promise<void> {
    return this.admitEvent(
      plan,
      {
        externalUserId: ownerOf(row, { wf }),
        runId,
        initialScope: { trigger: payload },
        workflowId: wf.id,
        workflowVersionId: versionId,
        source: 'trigger',
        startedBy: null,
        environment: env.name,
        environmentId: env.id,
        orgId: wf.orgId,
      },
      settledForAnApp,
    );
  }

  // An event `settled` calls done is acknowledged, not refused: one whose id already holds a run it cannot start again was admitted before.
  private async admitEvent(
    plan: DagPlan,
    opts: RunDispatchOptions & { runId: string },
    settled: (err: unknown) => err is DomainError,
  ): Promise<void> {
    try {
      await this.runs.admit(plan, opts);
    } catch (err) {
      if (!settled(err)) throw err;
    }
  }

  /**
   * The events a due activation yields this cycle, dispatched by source: schedule tick,
   * SDK polling trigger, else the hand-polled Composio-poll rail.
   */
  private async pollableEvents(
    row: RuntimeTriggerActivationEntity,
    store: ProviderStore,
    wf: WorkflowEntity,
  ): Promise<PolledEvents> {
    if (row.kind === ORCHESTR_SCHEDULE_KIND) {
      return { events: await this.scheduleActivationEvents(row, store), more: false };
    }
    const externalUserId = row.connectionOwnerUserId ?? wf.userId ?? '';
    if (this.sdkPolling.isPollingTrigger(row.triggerType)) {
      return this.sdkPolling.pollOne(row.triggerType, {
        externalUserId,
        props: row.props ?? {},
        auth: row.connectionId ? { connectionId: row.connectionId } : null,
        store,
      });
    }
    return this.lifecycle.pollTrigger({
      externalUserId,
      triggerId: row.triggerType,
      props: row.props ?? {},
      auth: row.connectionId ? { connectionId: row.connectionId } : undefined,
      store,
    });
  }

  /** A schedule activation's due tick — over the activation store (the canvas schedule). */
  private async scheduleActivationEvents(
    row: RuntimeTriggerActivationEntity,
    store: ProviderStore,
  ): Promise<TriggerEvent[]> {
    const schedule = parseScheduleProps(row.props);
    const cursor = await store.get<string>(SCHEDULE_CURSOR_KEY);
    const lastFire = countedFrom(cursor, row.createdAt);
    const nowTs = new Date();
    const scheduledAt = dueAt(schedule, lastFire, nowTs);
    if (!scheduledAt) return [];
    await store.put(SCHEDULE_CURSOR_KEY, nowTs.toISOString());
    const tick = scheduledAt.toISOString();
    return [{ payload: { scheduled_at: tick, timezone: schedule.timezone }, key: tick }];
  }

  /**
   * Resolve an activation row to its live fire target: workflow → env → PINNED version → IR.
   * Re-resolved on every fire (so a promote takes effect next tick); throws land on `last_error`.
   */
  private async resolveActivationTarget(row: RuntimeTriggerActivationEntity): Promise<ActivationTarget> {
    const target = await this.pointedTarget(row);
    if ('missing' in target) throw new Error(target.missing);
    return target;
  }

  // The version an activation's environment points at, or why there is none.
  private async pointedTarget(
    row: RuntimeTriggerActivationEntity,
  ): Promise<ActivationTarget | { missing: string }> {
    const em = this.dataSource.manager;
    const wf = await em.findOne(WorkflowEntity, { where: { id: row.workflowId } });
    if (!wf) return { missing: `Bound workflow ${row.workflowId} no longer exists` };
    const env = await em.findOne(EnvironmentEntity, { where: { id: row.environmentId } });
    if (!env) return { missing: `Activation environment ${row.environmentId} no longer exists` };
    const versionId = await this.envPointers.resolveVersionIdForEnv(em, wf, env);
    if (!versionId) return { missing: `Workflow "${wf.name}" has no version promoted to ${env.name} yet` };
    const version = await em.findOne(WorkflowVersionEntity, { where: { id: versionId } });
    if (!version?.workflowIr) return { missing: `Workflow "${wf.name}"'s ${env.name} version has no IR` };
    return { wf, env, versionId, ir: version.workflowIr as unknown as WorkflowIR };
  }

  // A held webhook or subscription fires what reaches it only while the version its environment points at holds it as it is live, a webhook at the intake served for it.
  private async firingWhileHeld(rows: RuntimeTriggerActivationEntity[]): Promise<Set<string>> {
    const firing = new Set<string>();
    const env = this.config.get('env', { infer: true });
    for (const row of rows) {
      if (!row.held || !firesWhileHeld(actualOf(row).kind)) continue;
      const target = await this.pointedTarget(row);
      if (!('ir' in target)) continue;
      const trigger = triggerOf(target.ir, row.triggerNodeId);
      const webhookUrl = servedWebhookUrl(env, row.workflowId, target.env.name);
      if (holdsTrigger(row, trigger && { ...trigger, webhookUrl })) firing.add(row.id);
    }
    return firing;
  }

  /**
   * Resolve a `(workflow, env)` hit to its pinned version; null when unknown/unpromoted.
   * Env names canonicalize at this seam (`prod → production`, invariant #7).
   */
  private async resolveEnvVersion(
    em: EntityManager,
    wf: WorkflowEntity,
    environmentName: string,
  ): Promise<{ versionId: string; environmentId: string | null; environment: string } | null> {
    const canonical = canonicalEnvName(environmentName);
    if (wf.orgId) {
      // An org's env is its row: a name no env carries any more serves nothing, whatever a pointer still says.
      const env = await this.environments.findByNameForOrg(em, wf.orgId, canonical);
      const versionId = env ? await this.envPointers.resolveVersionIdForEnv(em, wf, env) : null;
      return env && versionId ? { versionId, environmentId: env.id, environment: env.name } : null;
    }
    // Org-less workflow: only the prod alias can be promoted without an env row.
    const versionId = await this.envPointers.resolveVersionId(em, wf, canonical);
    return versionId ? { versionId, environmentId: null, environment: canonical } : null;
  }

  /** The single inbound-webhook trigger node of a version (native or registered-webhook); null if none. */
  private findInboundWebhookNode(ir: WorkflowIR): IRNode | null {
    return (
      ir.nodes.find(
        (n) => n.node_type === INCOMING_WEBHOOK_PUBLIC || this.sdkWebhooks.isRegisteredWebhook(n.node_type),
      ) ?? null
    );
  }

  /** The single `orchestr:chat` trigger node of a version; null if none. */
  private findChatNode(ir: WorkflowIR): IRNode | null {
    return ir.nodes.find((n) => n.node_type === INCOMING_CHAT_PUBLIC) ?? null;
  }

  // The env-pinned version a webhook delivery runs; one that can't compile refuses the delivery, since no run of it could start.
  private async webhookPlan(
    wf: WorkflowEntity,
    ir: WorkflowIR,
    called: CalledWebhook | null,
  ): Promise<DagPlan> {
    try {
      return this.compiler.compile(ir, wf.id);
    } catch (err) {
      this.logger.warn(`workflow-env webhook ${wf.id}: its pinned version can't run: ${errorMessage(err)}`);
      const refusal = new DomainError(`Workflow can't run: ${errorMessage(err)}`, 422);
      await this.refusedCall(called, activationError(refusal));
      throw refusal;
    }
  }

  // Best-effort, and at most once a minute for one reason, since anyone who has the address can call it; a trigger held back keeps the reason it is held for.
  private async refusedCall(called: CalledWebhook | null, reason: string): Promise<void> {
    if (!called) return;
    try {
      const row = await this.dataSource.manager.findOne(RuntimeTriggerActivationEntity, { where: called });
      if (!row || heldBack(row)) return;
      const store = new DbActivationStore(this.dataSource.manager, row.id);
      const last = await store.get<RefusedCall>(REFUSED_CALL_KEY);
      const noted = row.lastError === reason && last?.reason === reason;
      const at = now();
      if (noted && at.getTime() - Date.parse(last.at) < REFUSED_CALL_INTERVAL_MS) return;
      // Before the row, whose reason an accepted call clears only while the store holds it too.
      await store.put<RefusedCall>(REFUSED_CALL_KEY, { at: at.toISOString(), reason });
      await this.writeOverAsRead(row.id, (current) =>
        heldBack(current)
          ? null
          : {
              lastPolledAt: current.lastPolledAt,
              ...failedAt(current, { during: 'call', cause: 'version', reason }, at),
            },
      );
    } catch (err) {
      this.logger.warn(`webhook intake: a refused call was not recorded: ${errorMessage(err)}`);
    }
  }

  // Best-effort: clears the reason calls were refused for, and no other.
  private async acceptedCall(called: CalledWebhook | null): Promise<void> {
    if (!called) return;
    try {
      const row = await this.dataSource.manager.findOne(RuntimeTriggerActivationEntity, { where: called });
      if (!row?.lastError) return;
      const last = await new DbActivationStore(this.dataSource.manager, row.id).get<RefusedCall>(
        REFUSED_CALL_KEY,
      );
      await this.writeOverAsRead(row.id, (current) =>
        current.lastError === last?.reason ? { lastPolledAt: current.lastPolledAt, ...WORKED } : null,
      );
    } catch (err) {
      this.logger.warn(`webhook intake: an accepted call was not recorded: ${errorMessage(err)}`);
    }
  }

  // Writes what `outcomeOf` answers only over the row as read (its xmin), read again whenever another write lands first, so a hold's reason stands; null leaves the row as it is, answered with false.
  private async writeOverAsRead(
    activationId: string,
    outcomeOf: (
      current: RuntimeTriggerActivationEntity,
    ) => Pick<RuntimeTriggerActivationEntity, 'lastPolledAt' | 'lastError' | 'fault'> | null,
  ): Promise<boolean> {
    const em = this.dataSource.manager;
    let written = 0;
    while (written === 0) {
      const [read] = await rawQuery<{ version: string }>(
        em,
        `SELECT xmin::text AS version FROM runtime_trigger_activations WHERE id = $1`,
        [activationId],
      );
      const current =
        read && (await em.findOne(RuntimeTriggerActivationEntity, { where: { id: activationId } }));
      const outcome = current && outcomeOf(current);
      if (!outcome) return false;
      written = await rawMutate(
        em,
        `UPDATE runtime_trigger_activations SET last_polled_at = $3, last_error = $4, fault = CAST($5 AS jsonb)
          WHERE id = $1 AND xmin = $2::xid`,
        [
          activationId,
          read.version,
          outcome.lastPolledAt,
          outcome.lastError,
          outcome.fault && JSON.stringify(outcome.fault),
        ],
      );
    }
    return true;
  }

  // Admits a webhook delivery's run of an env-pinned version, env slots threaded when scoped; its outcome lands on the run.
  private async admitWebhookRun(
    wf: WorkflowEntity,
    resolved: { versionId: string; environmentId: string | null; environment: string },
    plan: DagPlan,
    eventPayload: unknown,
    runId: string,
    settled: (err: unknown) => err is DomainError = isRunExists,
  ): Promise<string> {
    const opts: RunDispatchOptions & { runId: string } = {
      externalUserId: wf.userId ?? '',
      runId,
      initialScope: { trigger: eventPayload },
      workflowId: wf.id,
      workflowVersionId: resolved.versionId,
      source: 'webhook',
      startedBy: null,
      ...(resolved.environmentId
        ? { environment: resolved.environment, environmentId: resolved.environmentId, orgId: wf.orgId }
        : {}),
    };
    await this.admitEvent(plan, opts, settled);
    return runId;
  }

  /**
   * The runtime health of a workflow's canvas-trigger activations — the read
   * counterpart of {@link pollActivation}'s writes. Authorized through the single policy point.
   */
  async activationHealth(principal: Principal, workflowId: string): Promise<ActivationHealthTold[]> {
    await this.access.require(principal, workflowId, 'read');
    const rows = await this.activationsOf([workflowId]);
    const refused = await this.connections.refusedKeysTold(
      signedIn(principal),
      rows.map((row) => faultOf(row)?.refused_key ?? null),
    );
    const health = await this.healthByRow(rows);
    return health.map(([, known], i) => ({ ...known, refused_key: refused[i] ?? null }));
  }

  private activationsOf(workflowIds: string[]): Promise<RuntimeTriggerActivationEntity[]> {
    return this.dataSource.manager.find(RuntimeTriggerActivationEntity, {
      where: { workflowId: In(workflowIds) },
      order: { createdAt: 'ASC' },
    });
  }

  // Unauthorized: whoever asks has decided that the caller may read these workflows.
  private async healthOf(workflowIds: string[]): Promise<Map<string, ActivationHealth[]>> {
    const rows = await this.activationsOf(workflowIds);
    const health = new Map<string, ActivationHealth[]>();
    for (const [row, known] of await this.healthByRow(rows)) {
      health.set(row.workflowId, [...(health.get(row.workflowId) ?? []), known]);
    }
    return health;
  }

  // One an operator paused registers nothing, so it is left out.
  private async webhooksOf(connectionId: string): Promise<ConnectionWebhook[]> {
    const rows = await this.dataSource.manager.find(RuntimeTriggerActivationEntity, {
      where: { connectionId, kind: 'registered_webhook', paused: false },
      order: { createdAt: 'ASC' },
    });
    const keyRevision = (await this.connections.keyRevisionsOf([connectionId])).get(connectionId)?.key;
    return (await this.healthByRow(rows)).map(([row, { environment, listening, last_error }]) => ({
      workflow_id: row.workflowId,
      environment,
      listening: listening && row.keyRevision === keyRevision,
      last_error,
    }));
  }

  private async healthByRow(
    rows: RuntimeTriggerActivationEntity[],
  ): Promise<Array<[RuntimeTriggerActivationEntity, ActivationHealth]>> {
    if (rows.length === 0) return [];
    const em = this.dataSource.manager;

    // The env FK is always live (cascade delete), so the PROD_ENV fallback is defensive only.
    const envIds = [...new Set(rows.map((r) => r.environmentId))];
    const envs = await em.find(EnvironmentEntity, { where: { id: In(envIds) } });
    const nameById = new Map(envs.map((e) => [e.id, e.name]));
    const firing = await this.firingWhileHeld(rows);
    const notes = await this.healthNotes(rows);
    const waiting = await this.waits.counted(rows.map((row) => row.id));

    return rows.map((row) => {
      const noted = notes.get(row.id) ?? new Map<string, unknown>();
      const entry: TriggerStanding = {
        environment: nameById.get(row.environmentId) ?? PROD_ENV,
        environment_id: row.environmentId,
        trigger_type: row.triggerType,
        kind: row.kind,
        active: !row.paused,
        held_back_by_slot: heldBack(row),
        listening: !row.paused && applyFinished(actualOf(row)) && (!heldBack(row) || firing.has(row.id)),
        status: activationStatus(row, waiting.get(row.id) ?? null),
        last_polled_at: row.lastPolledAt?.toISOString() ?? null,
        last_error: row.lastError,
        ...notedHealth(noted, row),
        waiting_events: waiting.get(row.id) ?? null,
        updated_at: row.updatedAt?.toISOString() ?? null,
      };
      const trouble = troubleOf(entry, faultOf(row));
      const lastFire = countedFrom(noted.get(SCHEDULE_CURSOR_KEY) as string | undefined, row.createdAt);
      const schedule =
        row.kind === 'schedule' ? scheduleHealth(row.props, lastFire, !row.paused && !trouble) : null;
      return [row, { ...entry, schedule, trouble }];
    });
  }

  private async healthNotes(
    rows: RuntimeTriggerActivationEntity[],
  ): Promise<Map<string, Map<string, unknown>>> {
    const stored = await rawQuery<{ activation_id: string; key: string; value: unknown }>(
      this.dataSource.manager,
      `SELECT activation_id, key, value FROM runtime_activation_store WHERE activation_id = ANY($1) AND key = ANY($2)`,
      [
        rows.map((row) => row.id),
        [
          MORE_WAITING_KEY,
          LEFT_OUT_KEY,
          REFUSED_CALL_KEY,
          TURNED_AWAY_KEY,
          THROWN_AWAY_KEY,
          SCHEDULE_CURSOR_KEY,
        ],
      ],
    );
    const notes = new Map<string, Map<string, unknown>>();
    for (const { activation_id, key, value } of stored) {
      notes.set(activation_id, (notes.get(activation_id) ?? new Map<string, unknown>()).set(key, value));
    }
    return notes;
  }
}

// Whoever calls a workflow's address hears that it is switched off without being told its name.
function atTheDoor<T>(answer: Promise<T>): Promise<T> {
  return answer.catch((err: unknown) => {
    throw isSwitchedOff(err) ? switchedOffAtTheDoor() : err;
  });
}

// An app's event refused for its own data, or for a variable with no value, is done too: its run is recorded as failed, and a resend or the next poll can't change it.
function settledForAnApp(err: unknown): err is DomainError {
  return isRunExists(err) || isDataRefusal(err) || isValueMissing(err);
}

/** Map an SDK `handleRequest` throw to the intake's status: 401 for a bad signature, else 400. */
function mapRegisteredWebhookError(err: unknown): DomainError {
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 401) return new DomainError('Invalid webhook signature', 401);
  const message = err instanceof Error && err.message ? err.message : 'Invalid webhook payload';
  return new DomainError(message, 400);
}

/**
 * Coerce a webhook delivery to the run's `trigger` scope. STABLE CONTRACT: `{{trigger.body}}`
 * is ALWAYS the whole raw payload whatever its shape; object keys are also spread, and `body`
 * deliberately wins over a same-named payload key (which stays at `{{trigger.body.body}}`).
 */
export function coerceWebhookBody(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? { ...(body as Record<string, unknown>), body }
    : { body };
}

function chatRunFailed(runId: string): DomainError {
  return new DomainError("This workflow couldn't answer. Its owner can see why in its runs.", 422, {
    run_id: runId,
  });
}

// As for a chat's visitor: the reason names a step and a variable, which are not the sender's to know.
function webhookRunFailed(runId: string): DomainError {
  return new DomainError("This workflow couldn't run. Its owner can see why in its runs.", 422, {
    run_id: runId,
  });
}

function runWithTimeout<T>(work: Promise<T>, ms: number, runId: string): Promise<T> {
  return withDeadline(
    work,
    ms,
    () =>
      new DomainError(
        `Chat run ${runId} did not complete within ${ms}ms — chat is for fast flows; poll run history for the result`,
        504,
      ),
  );
}

function heldBack(row: RuntimeTriggerActivationEntity): boolean {
  return heldBackBySlot({ ...actualOf(row), held: row.held });
}

// Whose account the runs of an activation's events are started as; a registered webhook's are its workflow's owner's.
function ownerOf(
  row: Pick<RuntimeTriggerActivationEntity, 'kind' | 'connectionOwnerUserId'>,
  { wf }: Pick<ActivationTarget, 'wf'>,
): string {
  const own = row.kind === REGISTERED_WEBHOOK_KIND ? null : row.connectionOwnerUserId;
  return own ?? wf.userId ?? '';
}

/** What a run of an app's event reads as its trigger. */
function triggerScopeOf(row: Pick<RuntimeTriggerActivationEntity, 'kind'>, payload: unknown): unknown {
  return row.kind === REGISTERED_WEBHOOK_KIND ? coerceWebhookBody(payload) : payload;
}

// Whether what a trigger shows is of its events, or nothing, so what becomes of the next one may take its place.
function ofEvents(row: RuntimeTriggerActivationEntity): boolean {
  if (heldBack(row)) return false;
  const fault = faultOf(row);
  return fault === null || fault.during === 'event';
}

function outcomeOfEvent(row: RuntimeTriggerActivationEntity, fired: Fired): ActivationOutcome {
  if (fired === 'admitted') return WORKED;
  if ('waits' in fired) return outcomeOfWait(row, fired.waits);
  return isRoomToWaitRefusal(fired.error)
    ? outcomeOfWait(row, null)
    : failedAt(row, failureOf(fired.error, 'event'));
}

// Says what its events wait for now, since the first of them did; one behind others changes nothing.
function outcomeOfWait(row: RuntimeTriggerActivationEntity, refusal: DomainError | null): ActivationOutcome {
  if (!refusal || !ofEvents(row)) return { lastError: row.lastError, fault: row.fault };
  const failure = failureOf(refusal, 'event');
  const fault = faultOf(row);
  return fault?.cause === 'no_room'
    ? { lastError: failure.reason, fault: { ...fault, reason: failure.reason } }
    : failedAt(row, failure);
}

// A trigger with too much data for its workspace leaves the others there their turn; what is full of runs has room for none.
function turnEndedBy({ details }: DomainError): Turn {
  if (details?.limit === 'instance.unfinished_bytes') return 'server_full';
  return details?.limit === 'workspace.unfinished_bytes' ? 'trigger_over' : 'workspace_full';
}

function sameLiveTrigger(a: RuntimeTriggerActivationEntity, b: RuntimeTriggerActivationEntity): boolean {
  return (
    a.triggerType === b.triggerType &&
    deepEqual(a.props, b.props) &&
    deepEqual(a.materialized, b.materialized)
  );
}

/** Roll an activation row up to a single health status (paused → error → ok → idle). */
function activationStatus(
  row: RuntimeTriggerActivationEntity,
  waiting: WaitingEvents | null,
): ActivationHealth['status'] {
  if (row.paused) return 'paused';
  if (row.lastError) return recordedWorkspaceRunLimit(row.lastError) ? 'at_run_limit' : 'error';
  if (waiting) return 'at_run_limit';
  if (row.lastPolledAt) return 'ok';
  return 'idle';
}

/** The Composio trigger-instance id (`ti_…`) a delivery names; `null` → not routable (400). */
function composioDeliveryTriggerId(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const metadata = isRecord(body.metadata) ? body.metadata : null;
  const fromMeta = metadata && typeof metadata.trigger_id === 'string' ? metadata.trigger_id : null;
  if (fromMeta) return fromMeta;
  return typeof body.trigger_id === 'string' && body.trigger_id ? body.trigger_id : null;
}

/** The Composio connected-account id a delivery names; `null` when absent (check skipped). */
function composioDeliveryAccountId(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const metadata = isRecord(body.metadata) ? body.metadata : null;
  const id =
    metadata && typeof metadata.connected_account_id === 'string' ? metadata.connected_account_id : '';
  return id || null;
}

/** The payload downstream nodes see as `{{trigger}}` — the delivery's `data`, else the whole body. */
function composioDeliveryPayload(body: unknown): unknown {
  if (isRecord(body) && 'data' in body) return body.data;
  return body;
}

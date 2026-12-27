import { Injectable, Logger } from '@nestjs/common';

import { withDeadline } from '../common/deadline';
import { runBounded } from '../common/bounded';
import { errorMessage } from '../common/error-message';
import { ShutdownDeadline, untilStopping } from '../common/shutdown-deadline';
import { JobRegistry, JobSender } from '../jobs/jobs.module';
import type { ActivationHealth, ConnectionWebhook } from './activation-health';

/** pg-boss queue that reconciles ONE workflow's trigger activations (payload: `{ workflowId }`), at most one job per workflow waiting. */
export const RECONCILE_QUEUE = 'trigger-reconcile';
/** pg-boss queue that reconciles ALL workflows — the periodic safety-net full sweep. */
export const RECONCILE_SWEEP_QUEUE = 'trigger-reconcile-sweep';

/** At most this many queued inline reconciles run at once, and as many a pointer move waits for, so a burst cannot run the database pool dry. */
const INLINE_CONCURRENCY = 5;

/** How long a pointer move or a replaced key waits for its triggers to be set up before it answers without them. */
const SETTLE_MS = 10_000;

/** At most this many of the workflows a replaced key waits for are set up at once, which leaves room for a pointer move. */
const SETTLE_TOGETHER = 3;

/** The reconcile handler the signal seam drives inline when pg-boss is off. */
export type InlineReconcile = (workflowId: string) => Promise<void>;
/** The trigger layer's answer to how the triggers of these workflows stand, by workflow. */
export type HealthReader = (workflowIds: string[]) => Promise<Map<string, ActivationHealth[]>>;
/** The trigger layer's answer to how the webhooks registered as a connection stand. */
export type WebhookReader = (connectionId: string) => Promise<ConnectionWebhook[]>;

/**
 * The pointer/slot-move → reconcile SIGNAL seam: the signal carries only a workflow
 * id, and the reconcile recomputes that workflow's whole desired set. MUST stay dependency-light
 * (the jobs module and the stop's deadline only) — workflows/environments depend on it, so importing the trigger layer would
 * be a module cycle. With pg-boss off it runs inline via a handler registered at boot.
 */
@Injectable()
export class TriggerSignalsService {
  private readonly logger = new Logger(TriggerSignalsService.name);
  private inline: InlineReconcile | null = null;
  private health: HealthReader | null = null;
  private webhooks: WebhookReader | null = null;
  private readonly waiting: string[] = [];
  private readonly running = new Set<string>();
  private settling = 0;

  constructor(
    private readonly jobs: JobSender,
    private readonly registry: JobRegistry,
    private readonly deadline: ShutdownDeadline,
  ) {}

  /** The trigger layer wires its reconciler here at boot (registered in every mode). */
  registerInline(handler: InlineReconcile): void {
    this.inline = handler;
    this.drain();
  }

  /** The trigger layer wires its health read here at boot. */
  registerHealth(reader: HealthReader): void {
    this.health = reader;
  }

  /** The trigger layer wires its read of a connection's webhooks here at boot. */
  registerWebhooks(reader: WebhookReader): void {
    this.webhooks = reader;
  }

  /** How each webhook a trigger registered as connection `id` stands. */
  async webhooksOf(id: string): Promise<ConnectionWebhook[]> {
    return this.webhooks ? this.webhooks(id) : [];
  }

  /** How the triggers of each of `workflowIds` stand, a workflow without any left out. */
  async healthOf(workflowIds: string[]): Promise<Map<string, ActivationHealth[]>> {
    return this.health && workflowIds.length > 0 ? this.health(workflowIds) : new Map();
  }

  /** {@link settleAll}, for its triggers in that environment alone (null: an org-less workflow, which has none). */
  async settle(workflowId: string, environmentId: string | null): Promise<ActivationHealth[] | null> {
    const health = await this.settleAll(workflowId);
    return health && health.filter((entry) => entry.environment_id === environmentId);
  }

  /**
   * Reconcile `workflowId` after a pointer move or its switch, and answer how its triggers stand, or null while that
   * isn't known: a set-up that takes longer, or is still going as the service stops, goes on, and one that fails
   * outright, or comes while many are waited for or once the service stops, is queued. Never throws.
   */
  async settleAll(workflowId: string): Promise<ActivationHealth[] | null> {
    try {
      if (!(await this.reconciledWithin(workflowId, SETTLE_MS))) return null;
      return (await this.healthOf([workflowId])).get(workflowId) ?? [];
    } catch (err) {
      this.logger.warn(`triggers of ${workflowId}: ${errorMessage(err)}`);
      return null;
    }
  }

  /** Reconcile each of `workflowIds`, a few at a time, and answer which of them were done in time; the rest go on, or are queued. Never throws. */
  async settleEach(workflowIds: readonly string[]): Promise<ReadonlySet<string>> {
    const until = Date.now() + SETTLE_MS;
    const done = new Set<string>();
    await runBounded(workflowIds, SETTLE_TOGETHER, async (workflowId) => {
      const left = until - Date.now();
      if (left <= 0) return this.enqueue(workflowId);
      if (await this.reconciledWithin(workflowId, left)) done.add(workflowId);
    });
    return done;
  }

  // Whether a reconcile of `workflowId` was done within `ms`. Never throws.
  private async reconciledWithin(workflowId: string, ms: number): Promise<boolean> {
    const { inline } = this;
    if (!inline || this.settling >= INLINE_CONCURRENCY || this.deadline.signal.aborted) {
      await this.enqueue(workflowId);
      return false;
    }
    this.settling += 1;
    const reconciled = this.registry.track(
      RECONCILE_QUEUE,
      inline(workflowId)
        .finally(() => {
          this.settling -= 1;
        })
        .then(
          () => true,
          async (err: unknown) => {
            this.logger.warn(`reconcile of ${workflowId} failed: ${errorMessage(err)}`);
            await this.enqueue(workflowId);
            return false;
          },
        ),
    );
    try {
      const late = () => new Error('its triggers are still being set up');
      return await withDeadline(untilStopping(reconciled, this.deadline.signal), ms, late);
    } catch (err) {
      this.logger.warn(`triggers of ${workflowId}: ${errorMessage(err)}`);
      return false;
    }
  }

  /**
   * Reconcile `workflowId` and WAIT for it — for a caller that has to report the activation state
   * it just created, rather than assert one. Falls back to the queue when no handler is wired.
   */
  async reconcileNow(workflowId: string): Promise<void> {
    if (!this.inline) return this.enqueue(workflowId);
    try {
      await this.registry.track(RECONCILE_QUEUE, this.inline(workflowId));
    } catch (err) {
      // The row's `last_error` is what the caller reports; this line is for the operator.
      this.logger.warn(`reconcile of ${workflowId} failed: ${errorMessage(err)}`);
    }
  }

  /**
   * Enqueue a reconcile of `workflowId` — best-effort, so a failure never breaks the move that
   * triggered it. Call AFTER the move's transaction commits, so the reconcile reads new pointers.
   */
  async enqueue(workflowId: string): Promise<void> {
    try {
      // A reconcile reads the state when it starts, so one waiting job per workflow covers every change before it.
      if (await this.jobs.send(RECONCILE_QUEUE, { workflowId }, { singletonKey: workflowId })) return;
      // Fire-and-forget: the caller must not block on provider registration.
      if (!this.waiting.includes(workflowId)) this.waiting.push(workflowId);
      this.drain();
    } catch (err) {
      this.logger.warn(`enqueue reconcile of ${workflowId} failed: ${errorMessage(err)}`);
    }
  }

  private drain(): void {
    const inline = this.inline;
    for (let next = this.nextWaiting(); inline && next >= 0; next = this.nextWaiting()) {
      const [workflowId] = this.waiting.splice(next, 1) as [string];
      this.running.add(workflowId);
      const reconciled = inline(workflowId)
        .catch((err: unknown) =>
          this.logger.warn(`inline reconcile of ${workflowId} failed: ${errorMessage(err)}`),
        )
        .finally(() => {
          this.running.delete(workflowId);
          this.drain();
        });
      void this.registry.track(RECONCILE_QUEUE, reconciled);
    }
  }

  // A workflow being reconciled keeps its one waiting entry until that reconcile ends, as the queue keeps one job. A stop starts none: the next boot finds what is missing.
  private nextWaiting(): number {
    if (this.running.size >= INLINE_CONCURRENCY || this.deadline.signal.aborted) return -1;
    return this.waiting.findIndex((workflowId) => !this.running.has(workflowId));
  }
}

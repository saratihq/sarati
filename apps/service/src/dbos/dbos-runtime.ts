import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DBOS, Error as DbosErrors, StatusString, type WorkflowStatus } from '@dbos-inc/dbos-sdk';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import type { EnvConfig } from '../config/env.config';
import type { RunLimits } from '../entitlements/run-limits';
import type { DurableStep } from '../providers/durable-step';
import type { RunOptions } from '../runtime/base-plan-interpreter';
import type { DagPlan } from '../runtime/dag-plan';
import { DagInterpreter } from '../runtime/dag-interpreter';
import { HeldData } from '../runtime/held-data';
import { RunRecorderService } from '../runtime/run-recorder.service';
import type { RunResult, RunStatus } from '../runtime/run-plan';
import { outputTaken, type TakenOver } from '../runtime/taken-over';
import { planRefusal } from '../runtime/plan-size';
import { dataRefusal, triggerRefusal } from '../runtime/stored-data';
import { runBegins, traceLink } from '../tracing/load';
import { DbosDurableStep, RowGatedDurableStep, RunAlreadyEnded } from './dbos-durable-step';
import { RecordedOps } from './recorded-ops';
import type { PlanWorkflowArgs, RecordedRun } from './recorded-run';
import { RecoveryGuard } from './recovery-guard';
import {
  RUN_PLAN_V2_WORKFLOW,
  RUN_PLAN_V3_WORKFLOW,
  RUN_PLAN_WORKFLOW,
  RUN_PLAN_WORKFLOWS,
  SEQUENCED_WORKFLOWS,
} from './run-plan-workflow';
import { RunsUnderWay } from './runs-under-way';
import { SequencedDurableStep, dbosOps } from './sequenced-durable-step';

/**
 * Runs the `DagInterpreter` as a registered DBOS workflow; registration is at module load
 * because it must precede `DBOS.launch()`, and checkpointed args must stay plain data.
 */
let activeInterpreter: DagInterpreter | null = null;
let activeRecorder: RunRecorderService | null = null;
let activeGuard: RecoveryGuard | null = null;
let activeHeld: HeldData | null = null;
let activeRuns = new RunsUnderWay();
const durableStep = new DbosDurableStep();

type Engine = Pick<
  RunOptions,
  'sharedTopicsByStep' | 'everyWaitByStep' | 'budgetCharged' | 'ownErrorLanePaths'
>;

function runPlan(
  args: PlanWorkflowArgs,
  substrate: DurableStep,
  engine: Engine,
  guard: RecoveryGuard | null,
): Promise<RunResult> {
  const ids = { runId: args.runId ?? DBOS.workflowID ?? '', planId: args.plan.id };
  return activeRuns.run(ids, substrate, (durable) => runPlanOn(args, durable, engine, guard));
}

// One run on either engine: the row gate first, before the run writes anything, then the legacy engine's recovery guard, then the plan.
async function runPlanOn(
  args: PlanWorkflowArgs,
  substrate: DurableStep,
  engine: Engine,
  guard: RecoveryGuard | null,
): Promise<RunResult> {
  if (!activeInterpreter) throw new Error('DbosRuntime is not initialized (no interpreter bound)');
  const { runId } = args;
  const recorder = activeRecorder;
  const interpreter = activeInterpreter;
  const held = activeHeld?.of(runId);
  const gated =
    runId && recorder ? new RowGatedDurableStep(substrate, () => recorder.runStatus(runId)) : null;
  const run = runBegins(
    {
      id: runId ?? args.plan.id,
      durable: { link: args.traceparent },
      facts: async () => (runId && recorder ? recorder.runFacts(runId) : null),
      isCancellation: (err) => (gated ?? substrate).isCancellation(err),
    },
    (plan: DagPlan, opts: RunOptions) => interpreter.run(plan, opts),
  );
  const enter = async (): Promise<void> => {
    await gated?.admit();
    if (gated && guard) {
      const checkpointed = { plan: args.plan, pins: args.pins ?? {}, initialScope: args.initialScope ?? {} };
      await guard.admit(runId!, checkpointed, () => gated.admit());
    }
  };
  try {
    await enter();
  } catch (err) {
    // It never reaches the plan, whose end is what drops a run's file blobs and what it holds.
    held?.release();
    await interpreter.cleanupBlobs(runId!);
    // Only its own workflow completes a run: this one ran to its end, and its process stopped before DBOS recorded that.
    if (err instanceof RunAlreadyEnded && err.status === 'completed' && recorder) {
      return { planId: args.plan.id, outputs: await recorder.runOutputs(runId!), trace: [] };
    }
    throw err;
  }
  return run(args.plan, {
    externalUserId: args.externalUserId,
    durable: gated ?? substrate,
    runId: args.runId,
    recorder: activeRecorder ?? undefined,
    initialScope: args.initialScope,
    // Pins ride the checkpointed args so a crash-resume replays the same pinned steps.
    pins: args.pins,
    // Checkpointed too, so a crash-resume rehydrates the env and re-resolves the slot connection.
    environment: args.environment,
    environmentId: args.environmentId,
    orgId: args.orgId,
    // Checkpointed so a resume re-publishes to the same `workflow:env:session` channel.
    chatChannelKey: args.chatChannelKey,
    limits: args.limits ?? null,
    takenOver: args.takenOver,
    skippedStepsFirst: args.skippedStepsFirst === true,
    ...engine,
  });
}

// DBOS gives a workflow up after its 101st start, a run that only waits included; here a step that takes the service down is given up instead ({@link UncleanEnds}).
const ANY_NUMBER_OF_STARTS = Number.MAX_SAFE_INTEGER;

// Registered for recovery only: a run it started resumes on it, and no new run starts on it.
DBOS.registerWorkflow(
  (args: PlanWorkflowArgs) =>
    runPlan(
      args,
      durableStep,
      {
        sharedTopicsByStep: args.sharedTopicsByStep === true,
        ownErrorLanePaths: false,
      },
      activeGuard,
    ),
  { name: RUN_PLAN_WORKFLOW, maxRecoveryAttempts: ANY_NUMBER_OF_STARTS },
);

const runPlanV2Workflow = DBOS.registerWorkflow(
  (args: PlanWorkflowArgs) =>
    runPlan(args, new SequencedDurableStep(dbosOps()), { everyWaitByStep: true, budgetCharged: true }, null),
  { name: RUN_PLAN_V2_WORKFLOW, maxRecoveryAttempts: ANY_NUMBER_OF_STARTS },
);

const runPlanV3Workflow = DBOS.registerWorkflow(
  (args: PlanWorkflowArgs) =>
    runPlan(args, new SequencedDurableStep(dbosOps()), { everyWaitByStep: true, budgetCharged: true }, null),
  { name: RUN_PLAN_V3_WORKFLOW, maxRecoveryAttempts: ANY_NUMBER_OF_STARTS },
);

// A workflow in one of these has ended, on whichever build ran it.
const ENDED: ReadonlySet<string> = new Set([
  StatusString.SUCCESS,
  StatusString.ERROR,
  StatusString.CANCELLED,
  StatusString.MAX_RECOVERY_ATTEMPTS_EXCEEDED,
]);

// Whether the workflow runs under a name this build runs; one another build started is that build's to resume.
function owned(status: WorkflowStatus): boolean {
  return RUN_PLAN_WORKFLOWS.has(status.workflowName);
}

// One a start took up again waits a moment in DBOS's own queue, at that start and at each after it.
const LIVE: ReadonlySet<string> = new Set([StatusString.PENDING, StatusString.ENQUEUED]);

// What `canResume` answers, for a workflow that exists.
function resumable(status: WorkflowStatus): boolean {
  return (
    LIVE.has(status.status) &&
    owned(status) &&
    status.executorId === DBOS.executorID &&
    status.applicationVersion === DBOS.applicationVersion
  );
}

const ENDING_MS = 2_000;
const ENDING_POLL_MS = 25;

// The workflow of a run whose row says that it has ended, which DBOS says a moment later; null for one that hasn't by then.
async function onceEnded(runId: string): Promise<WorkflowStatus | null> {
  const until = Date.now() + ENDING_MS;
  for (;;) {
    const [held] = await DBOS.listWorkflows({ workflowIDs: [runId], loadInput: true, loadOutput: false });
    if (held && ENDED.has(held.status)) return held;
    if (!held || !resumable(held) || Date.now() >= until) return null;
    await new Promise((resolve) => setTimeout(resolve, ENDING_POLL_MS));
  }
}

// The runtime's calls start, steer and read workflows; one made from inside a workflow would be recorded as its op.
function outsideWorkflow(): void {
  if (DBOS.isWithinWorkflow()) throw new Error('DbosRuntime is called only from outside a durable workflow');
}

/** Whether DBOS holds a run's workflow ended, or still live: pending, enqueued, or anything else not ended. */
export type WorkflowState = 'ended' | 'live';

/** A durable run once its workflow is persisted; `result` settles as the run ends, and is asked `forHandle` by a caller who takes a handle instead once the service stops. */
export interface DurableRun {
  result: (forHandle?: boolean) => Promise<RunResult>;
}

// A workflow already holds the run id: one the legacy engine started, or one out of recovery attempts.
function alreadyHeld(err: unknown): boolean {
  return (
    err instanceof DbosErrors.DBOSConflictingWorkflowError ||
    err instanceof DbosErrors.DBOSMaxRecoveryAttemptsExceededError
  );
}

/** Every call waits for DBOS to launch, whatever made it and whenever it booted, and fails if it never will. */
@Injectable()
export class DbosRuntime {
  /** The durable runs of this process, as its stop meets them. */
  readonly underWay: RunsUnderWay;
  private readonly launch: Promise<void>;
  private settleLaunch!: { launched: () => void; refused: (reason: Error) => void };
  // Bare, outside the app, no byte limit is set.
  private readonly maxBytes: number;

  constructor(
    interpreter: DagInterpreter,
    @Optional() recorder?: RunRecorderService,
    @Optional() guard?: RecoveryGuard,
    @Optional() config?: ConfigService<{ env: EnvConfig }, true>,
    @Optional() held?: HeldData,
    @Optional() deadline?: ShutdownDeadline,
    @Optional() private readonly ops?: RecordedOps,
  ) {
    this.maxBytes = config?.get('env', { infer: true }).maxRequestBodyBytes ?? 0;
    activeInterpreter = interpreter;
    activeRecorder = recorder ?? null;
    activeGuard = guard ?? null;
    activeHeld = held ?? null;
    this.underWay = activeRuns = new RunsUnderWay(deadline?.signal);
    this.launch = new Promise<void>((launched, refused) => (this.settleLaunch = { launched, refused }));
    this.launch.catch(() => undefined);
  }

  /** DBOS has launched: every call waiting goes ahead, and every later one goes straight through. */
  launched(): void {
    this.settleLaunch.launched();
  }

  /** DBOS will not launch (it is off, its launch failed, or the service stopped first): every call fails with `reason`. A no-op once launched. */
  notLaunched(reason: Error): void {
    this.settleLaunch.refused(reason);
  }

  /** Resume a run suspended on a `waitForEvent` node; safe to call before it reaches the wait. A repeat of `key` is dropped, and a payload DBOS can't store is refused. */
  async sendEvent(runId: string, topic: string, payload: unknown, key?: string): Promise<void> {
    const refusal = dataRefusal(payload, this.maxBytes, 400);
    if (refusal) throw refusal;
    await this.outsideWorkflowOnceLaunched();
    return DBOS.send(runId, payload, topic, key);
  }

  /** Cancel a durable run at its next step boundary; a no-op for a run DBOS does not know or has finished. */
  async cancelWorkflow(runId: string): Promise<void> {
    await this.outsideWorkflowOnceLaunched();
    return DBOS.cancelWorkflow(runId);
  }

  /** Start a run durably, resolving once its workflow is persisted; `runId` is the idempotency key, so a run already on it starts nothing new. Data DBOS can't store is refused. */
  async startDurably(
    plan: DagPlan,
    opts: {
      externalUserId: string;
      runId: string;
      initialScope?: Record<string, unknown>;
      pins?: Record<string, unknown>;
      environment?: string | null;
      environmentId?: string | null;
      orgId?: string | null;
      chatChannelKey?: string | null;
      limits?: RunLimits;
      takenOver?: TakenOver;
    },
  ): Promise<DurableRun> {
    for (const data of Object.values(opts.initialScope ?? {})) {
      const refusal = triggerRefusal(data, this.maxBytes);
      if (refusal) throw refusal;
    }
    const refusal = dataRefusal(opts.pins, this.maxBytes, 400) ?? planRefusal(plan);
    if (refusal) throw refusal;
    await this.outsideWorkflowOnceLaunched();
    try {
      const workflow = opts.takenOver ? runPlanV3Workflow : runPlanV2Workflow;
      const handle = await DBOS.startWorkflow(workflow, { workflowID: opts.runId })({
        plan,
        ...opts,
        skippedStepsFirst: true,
        ...traceLink(),
      });
      return { result: (forHandle) => this.underWay.answered(opts.runId, handle.getResult(), forHandle) };
    } catch (err) {
      if (!alreadyHeld(err)) throw err;
      const held = DBOS.retrieveWorkflow<RunResult>(opts.runId);
      return { result: (forHandle) => this.underWay.answered(opts.runId, held.getResult(), forHandle) };
    }
  }

  /** What a run that has ended started with and what each of its ops came to; null where its record is gone, or isn't one the sequenced engine kept. */
  async recordOf(runId: string): Promise<RecordedRun | null> {
    await this.outsideWorkflowOnceLaunched();
    const held = await onceEnded(runId);
    if (!held || !SEQUENCED_WORKFLOWS.has(held.workflowName)) return null;
    const [args] = (held.input ?? []) as [PlanWorkflowArgs?];
    const ops = await DBOS.listWorkflowSteps(runId);
    if (!args?.plan || !ops) return null;
    return {
      args,
      ops,
      cancelled: held.status !== StatusString.ERROR && held.status !== StatusString.SUCCESS,
    };
  }

  /** Whether a workflow holds the run id, on any engine and in any state. */
  async holdsWorkflow(runId: string): Promise<boolean> {
    await this.outsideWorkflowOnceLaunched();
    const held = await DBOS.listWorkflows({ workflowIDs: [runId], loadInput: false, loadOutput: false });
    return held.length > 0;
  }

  /** How DBOS holds each of exactly `runIds`; an id it holds no workflow for is left out. */
  async workflowStates(runIds: readonly string[]): Promise<Map<string, WorkflowState>> {
    await this.outsideWorkflowOnceLaunched();
    const held = await DBOS.listWorkflows({ workflowIDs: [...runIds], loadInput: false, loadOutput: false });
    return new Map(
      held.map((status): [string, WorkflowState] => [
        status.workflowID,
        ENDED.has(status.status) ? 'ended' : 'live',
      ]),
    );
  }

  /** Delete one run's workflow from DBOS, with its ops, events and messages; only for one {@link workflowStates} answered ended. */
  async forgetWorkflow(runId: string): Promise<void> {
    await this.outsideWorkflowOnceLaunched();
    await DBOS.deleteWorkflows([runId], false);
  }

  /** Whether this instance can still take a durable run on to its end: pending or queued, a workflow it knows, and its own to recover. */
  async canResume(runId: string): Promise<boolean> {
    await this.outsideWorkflowOnceLaunched();
    const status = await DBOS.getWorkflowStatus(runId);
    return status !== null && resumable(status);
  }

  /**
   * Whether nothing will take the run's workflow on to its end: it has ended, or it runs under a name this build runs and
   * this instance can't resume it. `false` for a run with no workflow, and for one another build started.
   */
  async wontResume(runId: string): Promise<boolean> {
    await this.outsideWorkflowOnceLaunched();
    const status = await DBOS.getWorkflowStatus(runId);
    return status !== null && (ENDED.has(status.status) || (owned(status) && !resumable(status)));
  }

  /** Poll a durable run's status (and its outputs once it has completed). */
  async getRunStatus(runId: string): Promise<RunStatus> {
    await this.outsideWorkflowOnceLaunched();
    const handle = DBOS.retrieveWorkflow<RunResult>(runId);
    const status = await handle.getStatus();
    if (!status) return { runId, status: 'not_found' };
    if (status.status === 'SUCCESS') {
      const result = await handle.getResult();
      return { runId, status: 'completed', outputs: result.outputs };
    }
    if (status.status === 'CANCELLED') return { runId, status: 'cancelled' };
    if (status.status === 'ERROR' || status.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED') {
      return { runId, status: 'error', error: status.status };
    }
    return { runId, status: 'running' };
  }

  /** The whole plan a run was started with, its trigger's data and variables by name, and what it took over from the run it goes on from; null when no workflow holds the run. */
  async startedWith(
    runId: string,
  ): Promise<{ plan: DagPlan; scope: Record<string, unknown>; takenOver?: TakenOver } | null> {
    await this.outsideWorkflowOnceLaunched();
    const status = await DBOS.retrieveWorkflow(runId).getStatus();
    const [args] = (status?.input ?? []) as [PlanWorkflowArgs?];
    return args ? { plan: args.plan, scope: args.initialScope ?? {}, takenOver: args.takenOver } : null;
  }

  /** What a step made of one op returned in a run, or in the one it took the step over from, whole, as a replay reads it; null when that isn't recorded. */
  async stepReturned(runId: string, planId: string, stepKey: string): Promise<{ value: unknown } | null> {
    await this.outsideWorkflowOnceLaunched();
    const name = `step|${planId}:${stepKey}`;
    // Bare, outside the app, every op is read.
    const ops = await DBOS.listWorkflowSteps(runId, await this.ops?.placeOf(runId, name));
    const op = ops?.find((one) => one.name === name);
    if (op) return op.error ? null : { value: op.output };
    return outputTaken((await this.startedWith(runId))?.takenOver, stepKey);
  }

  private async outsideWorkflowOnceLaunched(): Promise<void> {
    outsideWorkflow();
    await this.launch;
  }
}

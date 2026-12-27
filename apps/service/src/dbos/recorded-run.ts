import type { RunLimits } from '../entitlements/run-limits';
import type { DagPlan } from '../runtime/dag-plan';
import type { TakenOver } from '../runtime/taken-over';

/** The plain-data args the durable workflow checkpoints. */
export interface PlanWorkflowArgs {
  plan: DagPlan;
  externalUserId: string;
  runId?: string;
  initialScope?: Record<string, unknown>;
  pins?: Record<string, unknown>;
  environment?: string | null;
  environmentId?: string | null;
  orgId?: string | null;
  chatChannelKey?: string | null;
  /** Set on every run started since waits on a shared topic receive on their own step's; absent on one recovered from before. */
  sharedTopicsByStep?: boolean;
  /** Set on every run started since skipped steps settle before any other starts; one without it keeps settling each as its turn comes, as its history was recorded. */
  skippedStepsFirst?: boolean;
  /** The per-run limits it was admitted under, so a replay never asks again; absent on a run admitted before limits existed. */
  limits?: RunLimits;
  /** The request that started it, in the form of the W3C header of that name; absent without one, or with tracing off as it started. */
  traceparent?: string;
  /** What the run takes over from the one it goes on from; on `orchestr.runPlan.v3` only. */
  takenOver?: TakenOver;
}

/** One op as DBOS keeps it, `functionID` being its place in the run. */
export interface RecordedOp {
  functionID: number;
  name: string;
  output: unknown;
  error: Error | null;
}

/** An ended run as DBOS keeps it. */
export interface RecordedRun {
  args: PlanWorkflowArgs;
  ops: readonly RecordedOp[];
  /** Whether it was stopped from outside, so an op under way then left no record; one that ended by itself recorded all it began. */
  cancelled: boolean;
}

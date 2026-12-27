import { DomainError } from '../common/domain-error';
import type { RunLimits } from '../entitlements/run-limits';
import type { DryRun } from './dry-run';
import type { RunMeter } from './run-meter';
import type { CalledRunsData } from './stored-data';
import type { VariableValue } from './variable-rules';

/**
 * The seam that runs one workflow inside another — shared by BOTH callers: an AI agent
 * picking a sub-workflow tool and an authored `orchestr:call_workflow` step. A port
 * rather than a direct import, because the runner sits above the interpreter and importing it would
 * be a module cycle. Unbound → the call fails with an honest error.
 */

/** A resolved sub-workflow invocation — the target and the input it runs on. */
export interface SubWorkflowCall {
  /** The `orchestr:call_workflow` node's referenced workflow id. */
  workflowId: string;
  /** The arguments the caller produced; they become the child's firing event. */
  input: unknown;
}

export interface SubWorkflowRunner {
  /** Where it refuses the call before the called run begins, its error says that nothing was sent; of a run that began it says nothing. */
  run(call: SubWorkflowCall, ctx: SubWorkflowContext): Promise<unknown>;
}

/** The run identity a sub-workflow call inherits (tenant + env scoping). */
export interface SubWorkflowContext {
  externalUserId: string;
  environment: string | null;
  environmentId: string | null;
  orgId: string | null;
  /** Parent run id — with `callKey`, the deterministic seed for the sub-run's id, so a crash-replay
   *  re-issues the SAME step idempotency keys (the SDK rail dedupes on them; Composio does not). */
  parentRunId: string;
  /** Run-stable per-call key (the parent's durable step key). */
  callKey: string;
  /** The PARENT's call depth; the runner enters at `depth + 1` and rejects beyond the fixed cap. */
  depth: number;
  /**
   * The legacy engine's in-memory invocation counter, inherited by the nested run so every agent under it shares one
   * budget. Charged by the AGENT path only, where the number of calls is the model's choice — an
   * authored step's fan-out is the loop the author wrote.
   */
  budget: { remaining: number };
  /** The parent's own — a preview parent runs the sub-workflow dry too, holding back what it does. */
  dryRun: DryRun;
  /** The parent's error-lane keying, which the child runs under too, so a legacy parent's child keeps its keys. */
  ownErrorLanePaths: boolean;
  /** When the parent settles skipped steps, which the child does too: it runs inside the parent's step, by the parent's rule. */
  skippedStepsFirst: boolean;
  /** The parent's budget mode, which the child runs under too. */
  budgetCharged: boolean;
  /** The root of the run tree, which the child's agents' sub-workflow calls are charged to as well. */
  rootRunId: string;
  /** The runs between the root and the caller, the caller last; empty when the root calls. */
  lineage: readonly string[];
  /** The caller's per-run limits, which the child runs under too; null when it has none. */
  limits: RunLimits | null;
  /** The run tree's one budget, which the child's steps are charged to as well; null when it has no limits. */
  meter: RunMeter | null;
  /** What the run tree's called runs hold together, which the child adds to while it runs. */
  calledRunsData: CalledRunsData;
  /** The variables the caller holds, by name, which the child gets too when it reads one or calls a workflow itself. */
  variables: Record<string, VariableValue>;
  /** The most bytes the calling step may return; 0 for no limit. */
  stepOutputMaxBytes: number;
}

const CALLED_LOOP_TOO_LARGE = 'called_loop_too_large';

/** The refusal of the rounds a called workflow ended with, more than its caller's step may return: the step goes on without them. */
export function calledLoopTooLarge(): DomainError {
  return new DomainError(
    'The called workflow ended in a loop whose list is too large to pass on, so this step has no result. Add a step after the loop that returns what you need.',
    422,
    { code: CALLED_LOOP_TOO_LARGE },
  );
}

/** Whether `err` is {@link calledLoopTooLarge} — by its recorded code, so it holds when DBOS replays it. */
export function isCalledLoopTooLarge(err: unknown): boolean {
  return (
    (err as { details?: { code?: unknown } } | null | undefined)?.details?.code === CALLED_LOOP_TOO_LARGE
  );
}

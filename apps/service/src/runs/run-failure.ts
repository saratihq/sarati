import { DomainError } from '../common/domain-error';
import { utcMinute } from '../common/utc-minute';
import { recordedRunLimit, RUN_LIMIT_REACHED } from '../entitlements/run-limits';
import { VARIABLES_NOT_SET } from '../environments/run-values';
import { CANCELLED_STEP_ERROR, REFUSED_RUN_ERROR_PREFIX } from '../runtime/run-recorder.service';

/** The structured payload a failed run's error carries, so the failure is debuggable without a second lookup. */
export interface RunFailureDetails {
  /** The run's handle — `GET /api/runs/:run_id` reads the same run with its step outputs. */
  run_id: string;
  /** The node whose failure ended the run; null when nothing ran or every failure was tolerated. */
  failed_node_id: string | null;
  /** The per-step log as of the failure, payloads withheld. */
  steps: Array<Record<string, unknown>>;
}

/** What a step reads that was under way when its run was ended for being unsafe to resume: it did not fail itself. */
export const NOT_RESUMED_STEP_ERROR = "Stopped when the service did — the run can't be resumed safely";

/** What a step reads that a cancel or an unsafe restart stopped: it did not fail itself. A step its run's limit cut off is not among them. */
export const STOPPED_WITH_ITS_RUN: readonly unknown[] = [NOT_RESUMED_STEP_ERROR, CANCELLED_STEP_ERROR];

/** The node whose failure ended the run — a tolerated (continue-on-fail) error is not it, nor a step in {@link STOPPED_WITH_ITS_RUN}; at a limit it is where the run stood. */
export function failedNodeIdOf(steps: ReadonlyArray<Record<string, unknown>>): string | null {
  const failed = steps.find(
    (s) => s.status === 'error' && s.continued !== true && !STOPPED_WITH_ITS_RUN.includes(s.error),
  );
  return typeof failed?.node_id === 'string' ? failed.node_id : null;
}

/** SQL for the step {@link failedNodeIdOf} names of the run `runId`, a column, with {@link STOPPED_WITH_ITS_RUN} as `stopped`. */
export function failedNodeIdSql(runId: string, stopped: string): string {
  return `(SELECT s.node_id FROM runtime_run_steps s
            WHERE s.run_id = ${runId} AND s.status = 'error' AND NOT s.continued AND COALESCE(s.error, '') <> ALL(${stopped})
            ORDER BY s.started_at LIMIT 1)`;
}

/** What a failed run's error may carry to a caller who may run a workflow but not read its runs. */
const TOLD_WITHOUT_READING = ['run_id', 'code', 'limit', 'max', 'retry_after_s'];

/** A failed run's error for that caller: the same message and status, without its steps. Any other error is as it was. */
export function withoutStepLog(err: unknown): unknown {
  if (!(err instanceof DomainError) || err.details?.run_id === undefined) return err;
  const told = Object.entries(err.details).filter(([key]) => TOLD_WITHOUT_READING.includes(key));
  return new DomainError(err.message, err.status, Object.fromEntries(told));
}

/** The step that ended a run, by its workflow's name for it. */
export interface FailedStep {
  id: string;
  name: string;
}

/** How the error begins of a run whose event waited for room, or for a version that can run, until it was given up; persisted, and told as it is, being ours. */
export const GIVEN_UP_PREFIX = "This event couldn't start for ";

/** The error of the run of an event that came at `receivedAt` and was given up `hours` later. */
export function givenUpError(hours: number, receivedAt: Date): string {
  return `${GIVEN_UP_PREFIX}${hours} ${hours === 1 ? 'hour' : 'hours'}. It came on ${utcMinute(receivedAt)}.`;
}

const stepFailed = (step: FailedStep): string => `Step "${step.name}" failed`;

/** What a run's recorded error reads for a key or agent of a team workspace: which step failed, and our own refusals as they are. An app's words can hold a teammate's data. No `took` is a run that took no step. */
export function toldRunError(
  error: string | null,
  took: { failed: FailedStep | null } | undefined,
): string | null {
  if (error === null) return null;
  if (recordedRunLimit(error, null)) return error;
  if (!took && [REFUSED_RUN_ERROR_PREFIX, GIVEN_UP_PREFIX].some((own) => error.startsWith(own))) return error;
  return took?.failed ? stepFailed(took.failed) : 'The run did not finish. Someone signed in can see why.';
}

// Ours by their code: a limit, a cancel, an id already taken, a workflow that doesn't compile, a variable with no value there.
const OWN_REFUSALS: readonly unknown[] = [
  RUN_LIMIT_REACHED,
  'run_cancelled',
  'run_exists',
  'compile_failed',
  VARIABLES_NOT_SET,
];

/** {@link toldRunError} for a caller still waiting: a failed run's error by the step `nameOf` names, without its steps. One of no run is as it was. */
export function toldFailure(err: unknown, nameOf: (nodeId: string) => string): unknown {
  if (!(err instanceof DomainError) || err.details?.run_id === undefined) return err;
  if (OWN_REFUSALS.includes(err.details.code)) return withoutStepLog(err);
  const { run_id, failed_node_id: id } = err.details;
  const failed = typeof id === 'string' ? { id, name: nameOf(id) } : null;
  return new DomainError(toldRunError(err.message, { failed })!, err.status, {
    code: 'run_failed',
    run_id,
    failed_node_id: failed?.id ?? null,
  });
}

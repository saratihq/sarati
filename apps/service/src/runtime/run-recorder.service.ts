import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsNull, Not, type DataSource, type EntityManager } from 'typeorm';

import { errorMessage } from '../common/error-message';
import { nameSaid } from '../common/said';
import { cutText, whole, wholeJson } from '../common/whole-json';
import type { RefusedKeyMark } from '../connections/refused-key';
import { RUN_ADMISSION_LOCK_SPACE } from '../database/advisory-lock-spaces';
import { newId } from '../database/ids';
import { rawMutate, rawMutateReturning, rawQuery } from '../database/raw-query';
import {
  RUN_ACTIVE_SECONDS,
  RUN_LIMIT_PREFIX,
  WORKSPACE_RUNNING_RUNS,
  WORKSPACE_UNFINISHED_RUNS,
  workspaceRunLimit,
  type DecidedRunLimits,
  type RunLimits,
  type WorkspaceRunLimits,
} from '../entitlements/run-limits';
import type { AgentResult } from './agent';
import type { DagPlan } from './dag-plan';
import { childPlans } from './event-wait';
import { planRefusal } from './plan-size';
import type { VariableValue } from './variable-rules';
import { TIMER_TOPIC_SQL_PREFIX } from './timer-wait';
import { type StepAt, UncleanEnds } from './unclean-ends';
import { assertSwitchedOn } from './workflow-switch';
import type { Maker } from '../database/entities/made-by';
import type { RunSource, RuntimeRunStatus, RuntimeStepKind } from '../database/entities/runtime-run.entity';

/** Per-VALUE storage cap: a value whose JSON is longer is stored as a {@link TruncatedValue}. */
const MAX_STORED_JSON_CHARS = 16_000;

/** How much of an oversized value's JSON is kept as a readable head. */
const TRUNCATED_HEAD_CHARS = 2_000;
/** What a step reads as when a cancel interrupted it, in place of the engine's own wording. */
export const CANCELLED_STEP_ERROR = 'Cancelled before it finished';
// What a step reads as when a stop for a limit interrupted it.
const STOPPED_STEP_ERROR = 'Stopped before it finished — the run reached a limit.';
/** What a step reads as when a restart cut it off and the run, started over, had no use for it. */
export const CUT_OFF_STEP_ERROR =
  'Cut off when the service restarted. The run then started over and ended without this step.';
// A run a limit ended: final, so nothing it does afterwards rewrites it.
const LIMIT_ENDED = `(status = 'error' AND starts_with(COALESCE(error, ''), '${RUN_LIMIT_PREFIX}'))`;
// Ends a step's wait and leaves any claim on it for that wait's own resume to settle.
const END_WAIT =
  'waiting_topic = NULL, waiting_since = NULL, waiting_timeout_at = NULL, delivery_topic = NULL';
/** SET clause that drops a step's claim. */
export const CLEAR_CLAIM = 'claimed_at = NULL, claimed_by = NULL, claimed_payload = NULL';
/** SET clause that ends a step's wait and any claim on it. */
export const CLEAR_WAIT = `${END_WAIT}, ${CLEAR_CLAIM}`;
/** SET clause that empties the run's slot. */
export const CLEAR_SLOT =
  'waiting_node_id = NULL, waiting_topic = NULL, waiting_since = NULL, waiting_timeout_at = NULL';

// The root's row is gone: a charge references it.
function isForeignKeyViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === '23503';
}

// A step `s` of run `x` that calls a run still in flight: an authored call's step, or an AI Agent's whose tool the run is.
const CALLING = `EXISTS (SELECT 1 FROM runtime_runs c
   WHERE c.parent_run_id = x.id AND c.status IN ('running', 'waiting')
     AND (c.parent_step_key = s.step_key OR starts_with(c.parent_step_key, s.step_key || '#')))`;

// SQL test that a lane of the run tree rooted at `alias` is in flight: a run of it with an open step neither parked nor calling a run in flight, or running between two steps.
function treeInFlight(alias: string): string {
  return `EXISTS (
    WITH RECURSIVE tree AS (
      SELECT ${alias}.id AS id, ${alias}.status AS status
      UNION ALL
      SELECT c.id, c.status FROM runtime_runs c JOIN tree t ON c.parent_run_id = t.id
       WHERE c.status IN ('running', 'waiting')
    )
    SELECT 1 FROM tree x
     WHERE x.status IN ('running', 'waiting')
       AND (EXISTS (SELECT 1 FROM runtime_run_steps s
                     WHERE s.run_id = x.id AND s.finished_at IS NULL AND s.waiting_topic IS NULL AND NOT ${CALLING})
            OR (x.status = 'running'
                AND NOT EXISTS (SELECT 1 FROM runtime_run_steps s WHERE s.run_id = x.id AND s.finished_at IS NULL))))`;
}

// SQL for when the run `alias`'s time in flight began: its start, the last time its whole tree came back from waiting, or `floor`, this process's start, whichever is latest.
function activeSince(alias: string, floor: string): string {
  return `GREATEST(${alias}.started_at, ${alias}.active_since, ${floor}::timestamptz)`;
}

/** SQL test that the run `alias` is a top-level run with a lane in flight past the time it was admitted under, counted from no earlier than `floor`. */
export function overActiveTime(alias: string, floor: string): string {
  return `${alias}.parent_run_id IS NULL AND ${alias}.status IN ('running', 'waiting')
    AND (${alias}.limits ->> '${RUN_ACTIVE_SECONDS}') IS NOT NULL
    AND ${activeSince(alias, floor)} < now() - make_interval(secs => (${alias}.limits ->> '${RUN_ACTIVE_SECONDS}')::int)
    AND ${treeInFlight(alias)}`;
}

// SQL for a run's workspace: its workflow's org, else the org it was started in.
function workspaceSql(workflowParam: string, orgParam: string): string {
  return `COALESCE((SELECT org_id FROM workflows WHERE id = ${workflowParam}), ${orgParam})`;
}

// SQL for who started a run: a called run's caller's, read in the insert, so a call made again after a crash records the same.
function starterSql(column: 'started_by_kind' | 'started_by_id' | 'started_by_name', param: string): string {
  return `CASE WHEN $13::varchar IS NULL THEN ${param}
                    ELSE (SELECT caller.${column} FROM runtime_runs caller WHERE caller.id = $13) END`;
}

/** SQL test that `alias` (a runtime_run_steps row) holds an open wait — parked, and the step not finished. */
export function parkedStep(alias: string): string {
  return `${alias}.waiting_topic IS NOT NULL AND ${alias}.finished_at IS NULL`;
}

/** {@link parkedStep} as a TypeORM `where`. */
export const PARKED_STEP = { waitingTopic: Not(IsNull()), finishedAt: IsNull() };

/** {@link parkedStep} for a step already loaded. */
export function isParkedStep(step: { waitingTopic: string | null; finishedAt: Date | null }): boolean {
  return step.waitingTopic !== null && step.finishedAt === null;
}

/** How every refused run's error begins; a run that executes records its own outcome over it. */
export const REFUSED_RUN_ERROR_PREFIX = "Workflow can't run: ";

// A run that took no step: its workflow never began, so nothing it did is undone or repeated.
const NO_STEP = 'NOT EXISTS (SELECT 1 FROM runtime_run_steps s WHERE s.run_id = runtime_runs.id)';

/** SQL for whether the run `run`, a table, was cancelled before it began a step itself: a step's row is written before it sends anything. */
export const cancelledIdleSql = (run: string): string =>
  `(${run}.status = 'cancelled' AND NOT EXISTS (SELECT 1 FROM runtime_run_steps s WHERE s.run_id = ${run}.id AND NOT s.taken_over))`;

/** An oversized stored value: the head of its JSON, plus the size it actually had. */
export interface TruncatedValue {
  truncated: true;
  /** The value's real JSON length, before truncation. */
  size_chars: number;
  /** The cap it exceeded. */
  max_chars: number;
  /** The first {@link TRUNCATED_HEAD_CHARS} characters of its JSON. */
  preview: string;
}

/** Read a stored output back as a {@link TruncatedValue}, or null when it was stored whole. */
export function truncatedValueOf(stored: unknown): TruncatedValue | null {
  if (stored === null || typeof stored !== 'object') return null;
  // EVERY field must match, so a provider payload that happens to carry `truncated` isn't mistaken for one.
  const marker = stored as Partial<TruncatedValue>;
  const shaped =
    marker.truncated === true &&
    typeof marker.size_chars === 'number' &&
    typeof marker.max_chars === 'number' &&
    typeof marker.preview === 'string';
  return shaped ? (marker as TruncatedValue) : null;
}

/** Provenance a run record carries beyond the plan itself. */
export interface RunStartMeta {
  /** The workflow this run executes (manual from-ir / workflow-bound trigger fires). */
  workflowId?: string | null;
  /** The exact workflow version executed (env-pointer resolution at fire time). */
  workflowVersionId?: string | null;
  /** What started the run. */
  source?: RunSource;
  /** Env NAME — a historical snapshot that survives an env delete/rename; null = Default. */
  environment?: string | null;
  /** Env id linking the row; null = Default. */
  environmentId?: string | null;
  /** The review this run tested (source='review_test'); else null. */
  reviewId?: string | null;
  /** Dry run (preview): no state-changing external call fired. */
  dryRun?: boolean;
  /** The run that called this one; null for a top-level run. */
  parentRunId?: string | null;
  /** The calling step's `step_key` in the parent run. */
  parentStepKey?: string | null;
  /** The caller's org, recorded when the run has no workflow of its own to take it from. */
  orgId?: string | null;
  /** The variables the run was given, by name; none for one that uses none. */
  vars?: Record<string, VariableValue> | null;
  /** Null for a trigger's; not read for a called run, whose row takes its caller's. */
  startedBy?: Maker | null;
  /** The run this one runs again; whoever asked keeps the answer that one gave, so no Reply step answers a second time. */
  againOf?: string | null;
}

/** What a run that never began would have started with, kept so that it can be run again. */
export interface StartData {
  scope: Record<string, unknown>;
  pins?: Record<string, unknown>;
}

/** What is kept of a run that never began: what it would have started with, or the id of the run it was to run again, which has all of that itself. */
export type KeptStart = StartData | { again_of: string };

/** The index that keeps a run from being run again twice. */
export const AGAIN_OF_INDEX = 'uq_runtime_runs_again_of';

/** What follows a failed try of a step. */
export type AfterFailedTry = { againInMs: number } | { error: string };

/** The tries of a step that failed so far: how many, how long its next one still waits, and the error if it was the last. */
export interface FailedTries {
  tries: number;
  waitMs: number;
  error: string | null;
}

/** What the steps after a failed one read of it: its error, and what an AI Agent had until then. */
export interface HandedOn extends Partial<Omit<AgentResult, 'steps'>> {
  steps?: AgentResult['steps'] | TruncatedValue;
  error: { message: string };
  __errored: true;
}

/** The interpreter's run-history seam, free of Nest/TypeORM; `stepWaiting`/`stepResumed` bracket each parked wait. */
export interface RunRecorder {
  runStarted(
    scopedRunId: string,
    runId: string,
    userId: string,
    plan: unknown,
    meta?: RunStartMeta,
  ): Promise<void>;
  /** Records that a step begins, or that its result is `takenOver` from an earlier run: true at its first start, false at a later one or where that can't be told. */
  stepStarted(
    scopedRunId: string,
    stepKey: string,
    nodeId: string,
    kind: RuntimeStepKind,
    pinned?: boolean,
    takenOver?: boolean,
  ): Promise<boolean>;
  /** `refusedKey` marks the pasted key a failed step had, for the key's owner. */
  stepFinished(
    scopedRunId: string,
    stepKey: string,
    output: unknown,
    error: string | null,
    refusedKey?: RefusedKeyMark | null,
  ): Promise<void>;
  /** The run's end interrupted the step, which reads whether a cancel or a limit did. */
  stepInterrupted(scopedRunId: string, stepKey: string): Promise<void>;
  /** The run went on from a step that failed, whose later steps read `handedOn` of it. */
  stepContinued(scopedRunId: string, stepKey: string, handedOn: HandedOn): Promise<void>;
  /** Has the Reply step `stepKey` answer for the run if none has yet: the step that does, or null when it can't be recorded. */
  runAnswered(scopedRunId: string, stepKey: string): Promise<string | null>;
  /** Record how many attempts a step took (retry-on-fail); 1 unless retried. */
  stepAttempts(scopedRunId: string, stepKey: string, attempts: number): Promise<void>;
  /** Record a failed try of a step: how long until its next one, or its error where it has none left. */
  stepTryFailed(scopedRunId: string, stepKey: string, tries: number, then: AfterFailedTry): Promise<void>;
  /** The tries of a step that failed before the service last ended in the middle of it, or null: its attempts begin anew. */
  failedTries(scopedRunId: string, stepKey: string): Promise<FailedTries | null>;
  /** The step's next try begins: it no longer waits for it. */
  stepTryBegins(scopedRunId: string, stepKey: string): Promise<void>;
  /** Why the step isn't run, the service having ended too often without being told to while it was running, or null. */
  stepRefusal(at: StepAt): Promise<string | null>;
  /** A part of the step ended, an agent's model turn or tool call: its strikes are counted anew. */
  stepMovedOn(scopedRunId: string, stepKey: string): Promise<void>;
  /** Record a step's non-fatal honesty warnings (e.g. a `{{ref}}` that resolved to nothing); never fails it. */
  stepWarnings(scopedRunId: string, stepKey: string, warnings: string[]): Promise<void>;
  /** Park a step on `topic` until `due`, else keeping the deadline a park on `topic` already has, else for `durationMs` from its start; resolves to its deadline. */
  stepWaiting(
    scopedRunId: string,
    stepKey: string,
    topic: string,
    durationMs: number,
    deliveryTopic?: string | null,
    due?: Date | null,
  ): Promise<Date | null>;
  /** The step's wait ended; `answered` when the run took an event, which credits its claim's decider on this step. */
  stepResumed(scopedRunId: string, stepKey: string, answered?: boolean): Promise<void>;
  runFinished(scopedRunId: string, outputs: unknown, error: string | null): Promise<void>;
  /** A cancel unwinds the run as a failure `runFinished` has just recorded; restore what actually ended it. */
  runUnwoundByCancel(scopedRunId: string): Promise<void>;
  /** Whether the run's row says a cancel or a limit ended it, so none of its steps is tried again. */
  isStopped(scopedRunId: string): Promise<boolean>;
  /** The run row's status; null when there is none or it cannot be read, which never stops a run. */
  runStatus(scopedRunId: string): Promise<RuntimeRunStatus | null>;
  /** Charge one sub-workflow call to its run tree, once per `callKey`: whether it is within `max`, answered alike each time; throws when it can't be charged. */
  chargeSubWorkflowCall(
    rootRunId: string,
    callKey: string,
    max: number,
    lineage: readonly string[],
  ): Promise<boolean>;
  /** Drop every charge `runId` and the runs it called made in the tree, before it runs again in their place. */
  forgetSubWorkflowCharges(rootRunId: string, runId: string): Promise<void>;
  /** Charge one step to its run tree's root, or answer the limit refusing it: past `maxSteps`, or in flight past `maxActiveSeconds`; throws when it can't be charged. */
  chargeRunStep(
    rootRunId: string,
    maxSteps: number | null,
    maxActiveSeconds: number | null,
  ): Promise<'steps' | 'active_seconds' | null>;
  /** A wait in the run tree rooted at `rootRunId` is about to end, still parked: with nothing else of the tree in flight, its time in flight starts again now; never throws. */
  runTreeResuming(rootRunId: string): Promise<void>;
}

/** A run being admitted, as {@link RunRecorderService.runsAdmitted} records it; `meta.orgId` is its workspace. */
export interface RunAdmission {
  scopedRunId: string;
  runId: string;
  userId: string;
  plan: unknown;
  meta: RunStartMeta;
  limits: DecidedRunLimits | null;
}

const hasCaps = (caps: WorkspaceRunLimits | undefined): caps is WorkspaceRunLimits =>
  caps !== undefined && (caps[WORKSPACE_RUNNING_RUNS] !== null || caps[WORKSPACE_UNFINISHED_RUNS] !== null);

/**
 * Persists run + per-step records. Every write is an UPSERT keyed on the scoped run id (and
 * step_key), because a DBOS crash-recovery re-executes the workflow body from the top. Every write but
 * a run's admission is best-effort — history must never fail a run, so errors are logged and swallowed deliberately.
 */
@Injectable()
export class RunRecorderService implements RunRecorder, OnModuleInit {
  private readonly logger = new Logger(RunRecorderService.name);
  private floor: Promise<Date> | null = null;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ends: UncleanEnds,
  ) {}

  /** Record a run as started; it takes over an id only a refusal holds, and leaves any run already on it as it was, but for the variables it is given now. */
  async runStarted(
    scopedRunId: string,
    runId: string,
    userId: string,
    plan: unknown,
    meta?: RunStartMeta,
  ): Promise<void> {
    // One given variables has to be recorded: they are the only sign of what it read.
    const vars = meta?.vars;
    const isNew = await this.insertRun('runStarted', scopedRunId, runId, userId, plan, meta, null, !vars);
    if (isNew || !vars) return;
    await rawMutate(
      this.dataSource.manager,
      `UPDATE runtime_runs SET vars = COALESCE(vars, '{}') || CAST($2 AS jsonb) WHERE id = $1`,
      [scopedRunId, JSON.stringify(vars)],
    );
  }

  /** Whether an earlier process began this run. Fails open: a run that waited through a restart must never end for a read that failed. */
  async begunEarlier(scopedRunId: string): Promise<boolean> {
    try {
      const [row] = await rawQuery<{ earlier: boolean }>(
        this.dataSource.manager,
        `SELECT started_at < $2 AS earlier FROM runtime_runs WHERE id = $1`,
        [scopedRunId, await this.inFlightFloor()],
      );
      return row?.earlier === true;
    } catch (err) {
      this.logger.warn(`reading when run ${scopedRunId} began failed: ${errorMessage(err)}`);
      return true;
    }
  }

  /** Settles the variables the runs under `root` read that their callers lack: one settled before keeps its value, in this one statement. All that are settled now, or null when `root` is not recorded. */
  async settleVariables(
    root: string,
    values: Record<string, VariableValue>,
  ): Promise<Record<string, VariableValue> | null> {
    const [row] = await rawMutateReturning<{ called_vars: Record<string, VariableValue> }>(
      this.dataSource.manager,
      `UPDATE runtime_runs SET called_vars = CAST($2 AS jsonb) || COALESCE(called_vars, '{}')
        WHERE id = $1 RETURNING called_vars`,
      [root, JSON.stringify(values)],
    );
    return row?.called_vars ?? null;
  }

  /** The variables the runs that `scopedRunIds` called may have read, their callers' and their own, with the value each had; one in two of them is the later's. None where nothing was called. */
  async variablesOfCalls(scopedRunIds: readonly string[]): Promise<Record<string, VariableValue>> {
    const rows = await rawQuery<{ had: Record<string, VariableValue> }>(
      this.dataSource.manager,
      `SELECT COALESCE(vars, '{}') || COALESCE(called_vars, '{}') AS had FROM runtime_runs
        WHERE id = ANY($1) AND EXISTS (SELECT 1 FROM runtime_runs called WHERE called.parent_run_id = ANY($1))
        ORDER BY started_at`,
      [scopedRunIds],
    );
    return Object.assign({}, ...rows.map((row) => row.had)) as Record<string, VariableValue>;
  }

  /** {@link runStarted} for runs admitted together into one workspace: whether each recorded its run; refuses all, recording none, when a workflow of theirs is switched off, it has no room or `assertRoom`, told which it recorded, throws. */
  async runsAdmitted(
    runs: readonly RunAdmission[],
    assertRoom?: (recorded: readonly boolean[]) => void,
  ): Promise<boolean[]> {
    const [first] = runs;
    if (!first) return [];
    const workspace = first.meta.orgId ?? null;
    if (runs.some((run) => (run.meta.orgId ?? null) !== workspace || run.userId !== first.userId)) {
      throw new Error('runs admitted together are of one workspace and one caller');
    }
    return this.dataSource.manager.transaction(async (tx) => {
      const recorded: boolean[] = [];
      for (const run of runs) {
        recorded.push(
          await this.insertRun(
            'runAdmitted',
            run.scopedRunId,
            run.runId,
            run.userId,
            run.plan,
            run.meta,
            null,
            false,
            run.limits?.run ?? null,
            tx,
          ),
        );
      }
      // An id already holding a run was admitted before, so its resend is acknowledged whatever the switch says now.
      await assertSwitchedOn(
        tx,
        runs.filter((_, i) => recorded[i]).map((run) => run.meta),
      );
      const caps = first.limits?.workspace;
      // Counted after the inserts, so an id already holding a run is never counted, and under the lock, so every admission counted before has committed.
      if (recorded.includes(true) && hasCaps(caps)) {
        await tx.query(`SELECT pg_advisory_xact_lock($1, hashtext($2::text))`, [
          RUN_ADMISSION_LOCK_SPACE,
          workspace ?? `user:${first.userId}`,
        ]);
        await assertWorkspaceRoom(tx, workspace, first.userId, caps);
      }
      assertRoom?.(recorded);
      return recorded;
    });
  }

  /** The workspace a run of `workflowId` started in `orgId` belongs to, as its row will record it. */
  async workspaceOf(workflowId: string | null, orgId: string | null): Promise<string | null> {
    const [row] = await rawQuery<{ org_id: string | null }>(
      this.dataSource.manager,
      `SELECT ${workspaceSql('$1::uuid', '$2::uuid')} AS org_id`,
      [workflowId, orgId],
    );
    return row?.org_id ?? null;
  }

  /** Record a run refused before any step ran, as already failed, with what it would have started with; it replaces an earlier refusal on the id, and leaves any run on it as it was, which answers false. */
  runRefused(
    scopedRunId: string,
    runId: string,
    userId: string,
    error: string,
    meta?: RunStartMeta,
    failOpen = true,
    startData: KeptStart | null = null,
  ): Promise<boolean> {
    // It leaves the run it would have run again as it is, to be run again.
    const refused = { ...meta, againOf: null };
    const em = this.dataSource.manager;
    return this.insertRun(
      'runRefused',
      scopedRunId,
      runId,
      userId,
      null,
      refused,
      error,
      failOpen,
      null,
      em,
      startData,
    );
  }

  private async insertRun(
    op: string,
    scopedRunId: string,
    runId: string,
    userId: string,
    plan: unknown,
    meta: RunStartMeta | undefined,
    error: string | null,
    failOpen = true,
    limits: RunLimits | null = null,
    em: EntityManager = this.dataSource.manager,
    startData: KeptStart | null = null,
  ): Promise<boolean> {
    const recorded = await this.write<unknown[]>(
      op,
      scopedRunId,
      [
        `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, plan, status, error, started_at, finished_at, workflow_id, source, environment, environment_id, workflow_version_id, review_id, dry_run, parent_run_id, parent_step_key, org_id, limits, vars, started_by_kind, started_by_id, started_by_name, again_of, answered_by, start_data)
       VALUES ($1, $2, $3, $4, CAST($5 AS json),
               CASE WHEN $16::text IS NULL THEN 'running' ELSE 'error' END, $16, now(),
               CASE WHEN $16::text IS NULL THEN NULL ELSE now() END,
               $6, $7, $8, $9, $10, $11, $12, $13, $14,
               ${workspaceSql('$6', '$15')}, CAST($18 AS json), CAST($19 AS jsonb),
               ${starterSql('started_by_kind', '$20::varchar')}, ${starterSql('started_by_id', '$21::uuid')},
               ${starterSql('started_by_name', '$22::varchar')}, $23::varchar,
               (SELECT earlier.answered_by FROM runtime_runs earlier WHERE earlier.id = $23::varchar), CAST($24 AS json))
       ON CONFLICT (id) DO UPDATE
          SET plan_id = EXCLUDED.plan_id, plan = EXCLUDED.plan, status = EXCLUDED.status,
              error = EXCLUDED.error, outputs = NULL, started_at = EXCLUDED.started_at,
              finished_at = EXCLUDED.finished_at, workflow_id = EXCLUDED.workflow_id,
              source = EXCLUDED.source, environment = EXCLUDED.environment,
              environment_id = EXCLUDED.environment_id, workflow_version_id = EXCLUDED.workflow_version_id,
              review_id = EXCLUDED.review_id, dry_run = EXCLUDED.dry_run,
              parent_run_id = EXCLUDED.parent_run_id, parent_step_key = EXCLUDED.parent_step_key,
              org_id = EXCLUDED.org_id, limits = EXCLUDED.limits, active_since = NULL, failure_counted = false,
              vars = EXCLUDED.vars,
              started_by_kind = EXCLUDED.started_by_kind, started_by_id = EXCLUDED.started_by_id,
              started_by_name = EXCLUDED.started_by_name, again_of = EXCLUDED.again_of,
              answered_by = EXCLUDED.answered_by, start_data = EXCLUDED.start_data
        WHERE runtime_runs.status = 'error' AND starts_with(runtime_runs.error, $17)
          AND COALESCE(json_typeof(runtime_runs.plan), 'null') = 'null'
          AND ${NO_STEP}
       RETURNING id`,
        [
          scopedRunId,
          runId,
          userId,
          planIdOf(plan),
          planJson(plan, meta?.source === 'sub_workflow'),
          meta?.workflowId ?? null,
          meta?.source ?? null,
          meta?.environment ?? null,
          meta?.environmentId ?? null,
          meta?.workflowVersionId ?? null,
          meta?.reviewId ?? null,
          meta?.dryRun ?? false,
          meta?.parentRunId ?? null,
          meta?.parentStepKey ?? null,
          meta?.orgId ?? null,
          whole(error),
          REFUSED_RUN_ERROR_PREFIX,
          limits ? JSON.stringify(limits) : null,
          meta?.vars ? JSON.stringify(meta.vars) : null,
          meta?.startedBy?.kind ?? null,
          meta?.startedBy?.id ?? null,
          meta?.startedBy?.name ?? null,
          meta?.againOf ?? null,
          startData ? JSON.stringify(startData) : null,
        ],
      ],
      failOpen,
      em,
    );
    return recorded?.length === 1;
  }

  async stepStarted(
    scopedRunId: string,
    stepKey: string,
    nodeId: string,
    kind: RuntimeStepKind,
    pinned = false,
    takenOver = false,
  ): Promise<boolean> {
    // `pinned` marks a REPLAYED step — set on both the insert and the crash-replay
    // UPSERT so history stays honest about which steps actually executed.
    // A row still running was cut off: its failed tries count on, an error on it is its last try's, and it waits on for its next, but for an agent, whose turn begins anew.
    // One given up keeps the start it was cut off in, which says what was lost at the same time.
    const started = await this.write<Array<{ first: boolean }>>('stepStarted', scopedRunId, [
      `INSERT INTO runtime_run_steps AS s (id, run_id, step_key, node_id, kind, status, started_at, pinned, begun_in, taken_over)
       VALUES ($1, $2, $3, $4, $5, 'running', now(), $6, $7, $8)
       ON CONFLICT (run_id, step_key)
       DO UPDATE SET status = 'running', pinned = $6, continued = false, handed_on = NULL, begun_in = CASE WHEN s.given_up THEN s.begun_in ELSE $7 END,
                     error = CASE WHEN s.status = 'running' THEN s.error END,
                     failed_tries = CASE WHEN s.status = 'running' THEN s.failed_tries ELSE 0 END,
                     next_try_at = CASE WHEN s.status = 'running' AND s.kind <> 'agent' THEN s.next_try_at END
       RETURNING xmax = 0 AS first`,
      [newId(), scopedRunId, stepKey, nodeId, kind, pinned, this.ends.thisStart, takenOver],
    ]);
    return started?.[0]?.first === true;
  }

  stepRefusal(at: StepAt): Promise<string | null> {
    return this.ends.refusal(at);
  }

  stepMovedOn(scopedRunId: string, stepKey: string): Promise<void> {
    return this.ends.movedOn(scopedRunId, stepKey);
  }

  async stepFinished(
    scopedRunId: string,
    stepKey: string,
    output: unknown,
    error: string | null,
    refusedKey: RefusedKeyMark | null = null,
  ): Promise<void> {
    // A replay finishes each step again: its first end stays.
    const finished = await this.write<
      [Array<{ kind: string; waiting_topic: string | null; claimed: boolean }>, number]
    >('stepFinished', scopedRunId, [
      `UPDATE runtime_run_steps
          SET status = $3, output = CAST($4 AS json), error = $5, finished_at = COALESCE(finished_at, now()),
              refused_key = CAST($6 AS jsonb)
        WHERE run_id = $1 AND step_key = $2
        RETURNING kind, waiting_topic, claimed_at IS NOT NULL AS claimed`,
      [
        scopedRunId,
        stepKey,
        error === null ? 'completed' : 'error',
        cappedJson(output),
        whole(error),
        refusedKey && JSON.stringify(refusedKey),
      ],
    ]);
    // A wait or claim still set here lost its resume write; recording it now credits a decision the step took.
    const step = finished?.[0][0];
    if (step && (step.waiting_topic || step.claimed)) {
      const took = step.kind === 'waitForEvent' && error === null && output !== null && output !== undefined;
      await this.stepResumed(scopedRunId, stepKey, took);
    }
  }

  async stepContinued(scopedRunId: string, stepKey: string, handedOn: HandedOn): Promise<void> {
    // The row already carries status='error' from stepFinished; this flags it as tolerated
    // so the runs panel shows "errored, continued" rather than a halt.
    await this.write('stepContinued', scopedRunId, [
      `UPDATE runtime_run_steps SET continued = true, handed_on = CAST($3 AS json) WHERE run_id = $1 AND step_key = $2`,
      [scopedRunId, stepKey, cappedJson(fittingHandedOn(handedOn))],
    ]);
  }

  async runAnswered(scopedRunId: string, stepKey: string): Promise<string | null> {
    const updated = await this.write<[Array<{ answered_by: string }>, number]>('runAnswered', scopedRunId, [
      `UPDATE runtime_runs SET answered_by = COALESCE(answered_by, $2) WHERE id = $1 RETURNING answered_by`,
      [scopedRunId, stepKey],
    ]);
    return updated?.[0][0]?.answered_by ?? null;
  }

  /** A called run that runs again whole answers anew: its caller never had the earlier answer. */
  async forgetAnswer(scopedRunId: string): Promise<void> {
    await this.write('forgetAnswer', scopedRunId, [
      `UPDATE runtime_runs SET answered_by = NULL WHERE id = $1 AND answered_by IS NOT NULL`,
      [scopedRunId],
    ]);
  }

  async stepAttempts(scopedRunId: string, stepKey: string, attempts: number): Promise<void> {
    await this.write('stepAttempts', scopedRunId, [
      `UPDATE runtime_run_steps SET attempts = $3 WHERE run_id = $1 AND step_key = $2`,
      [scopedRunId, stepKey, attempts],
    ]);
  }

  async stepTryFailed(
    scopedRunId: string,
    stepKey: string,
    tries: number,
    then: AfterFailedTry,
  ): Promise<void> {
    const [againInMs, error] = 'error' in then ? [null, then.error] : [then.againInMs, null];
    await this.write('stepTryFailed', scopedRunId, [
      `UPDATE runtime_run_steps
          SET attempts = $3, failed_tries = $3, next_try_at = now() + $4 * interval '1 millisecond', error = $5
        WHERE run_id = $1 AND step_key = $2`,
      [scopedRunId, stepKey, tries, againInMs, whole(error)],
    ]);
  }

  async stepTryBegins(scopedRunId: string, stepKey: string): Promise<void> {
    await this.write('stepTryBegins', scopedRunId, [
      `UPDATE runtime_run_steps SET next_try_at = NULL WHERE run_id = $1 AND step_key = $2`,
      [scopedRunId, stepKey],
    ]);
  }

  async failedTries(scopedRunId: string, stepKey: string): Promise<FailedTries | null> {
    const rows = await this.write<Array<FailedTries & { attempts: number }>>('failedTries', scopedRunId, [
      `SELECT failed_tries AS tries, error, attempts,
              GREATEST(0, COALESCE(EXTRACT(epoch FROM next_try_at - now()) * 1000, 0))::int AS "waitMs"
         FROM runtime_run_steps WHERE run_id = $1 AND step_key = $2`,
      [scopedRunId, stepKey],
    ]);
    const row = rows?.[0];
    if (row && row.tries > 0) return row;
    // Run again though it had ended, as when the workflow it is in starts over; a replay doesn't come here.
    if (row && row.attempts > 1) await this.stepAttempts(scopedRunId, stepKey, 1);
    return null;
  }

  async stepInterrupted(scopedRunId: string, stepKey: string): Promise<void> {
    const error = (await this.endedByLimit(scopedRunId)) ? STOPPED_STEP_ERROR : CANCELLED_STEP_ERROR;
    await this.stepFinished(scopedRunId, stepKey, null, error);
  }

  // Under the run's lock: DBOS hears of an end before the row that says which it was is committed.
  private async endedByLimit(scopedRunId: string): Promise<boolean> {
    try {
      const rows = await withRunLock(this.dataSource.manager, scopedRunId, (em) =>
        rawQuery(em, `SELECT 1 FROM runtime_runs WHERE id = $1 AND ${LIMIT_ENDED}`, [scopedRunId]),
      );
      return rows.length > 0;
    } catch (err) {
      this.logger.warn(`run history stepInterrupted failed for ${scopedRunId}: ${errorMessage(err)}`);
      return false;
    }
  }

  async stepWarnings(scopedRunId: string, stepKey: string, warnings: string[]): Promise<void> {
    await this.write('stepWarnings', scopedRunId, [
      `UPDATE runtime_run_steps SET warnings = CAST($3 AS json) WHERE run_id = $1 AND step_key = $2`,
      [scopedRunId, stepKey, wholeJson(warnings)],
    ]);
  }

  async stepWaiting(
    scopedRunId: string,
    stepKey: string,
    topic: string,
    durationMs: number,
    deliveryTopic: string | null = null,
    due: Date | null = null,
  ): Promise<Date | null> {
    // The deadline its substrate armed, else the one a park on this topic already keeps, else its step's start plus the window.
    const rows = await this.writeWait<Array<{ due: Date | null }>>('stepWaiting', scopedRunId, (em) =>
      em.query(
        `WITH parked AS (
           UPDATE runtime_run_steps
              SET waiting_since = CASE WHEN waiting_topic = $3 THEN waiting_since ELSE started_at END,
                  waiting_timeout_at = COALESCE($6::timestamptz,
                                                CASE WHEN waiting_topic = $3 THEN waiting_timeout_at
                                                     ELSE started_at + make_interval(secs => $4::double precision / 1000) END),
                  delivery_topic = $5,
                  waiting_topic = $3
            WHERE run_id = $1 AND step_key = $2 AND finished_at IS NULL AND resumed_at IS NULL
            RETURNING waiting_timeout_at
         )
         SELECT COALESCE(
                  (SELECT waiting_timeout_at FROM parked),
                  (SELECT COALESCE($6::timestamptz, started_at + make_interval(secs => $4::double precision / 1000))
                     FROM runtime_run_steps WHERE run_id = $1 AND step_key = $2)
                ) AS due`,
        [scopedRunId, stepKey, topic, durationMs, deliveryTopic, due],
      ),
    );
    return rows?.[0]?.due ?? null;
  }

  async stepResumed(scopedRunId: string, stepKey: string, answered = false): Promise<void> {
    try {
      await this.dataSource.manager.transaction(async (em) => {
        await lockRunRow(em, scopedRunId);
        // Read once under the step's lock, so the step and the run's slot credit the same claim; a replay finds it gone.
        const [claim] = answered
          ? await rawQuery<{ claimed_by: string; claimed_at: Date }>(
              em,
              `SELECT claimed_by, claimed_at FROM runtime_run_steps
                WHERE run_id = $1 AND step_key = $2 AND claimed_by IS NOT NULL FOR NO KEY UPDATE`,
              [scopedRunId, stepKey],
            )
          : [];
        await em.query(
          `UPDATE runtime_run_steps
              SET decided_by = COALESCE($3::uuid, decided_by), decided_at = COALESCE($4::timestamptz, decided_at),
                  ${CLEAR_WAIT}, resumed_at = COALESCE(resumed_at, now())
            WHERE run_id = $1 AND step_key = $2`,
          [scopedRunId, stepKey, claim?.claimed_by ?? null, claim?.claimed_at ?? null],
        );
        await deriveRunWait(em, scopedRunId, claim ? { by: claim.claimed_by, at: claim.claimed_at } : null);
      });
    } catch (err) {
      this.logger.warn(`run history stepResumed failed for ${scopedRunId}: ${errorMessage(err)}`);
    }
  }

  async runFinished(scopedRunId: string, outputs: unknown, error: string | null): Promise<void> {
    await this.endCutOffSteps('runFinished', scopedRunId);
    // A cancel and a limit's end are final: nothing the run does after either may rewrite it as completed or failed.
    await this.write('runFinished', scopedRunId, [
      `UPDATE runtime_runs
          SET status = $2, outputs = CAST($3 AS json), error = $4, finished_at = now(), ${CLEAR_SLOT}
        WHERE id = $1 AND status <> 'cancelled' AND NOT ${LIMIT_ENDED}`,
      [scopedRunId, error === null ? 'completed' : 'error', cappedOutputsJson(outputs), whole(error)],
    ]);
    await this.clearWaits('runFinished', scopedRunId);
  }

  async runUnwoundByCancel(scopedRunId: string): Promise<void> {
    await this.endCutOffSteps('runUnwoundByCancel', scopedRunId);
    await this.write('runUnwoundByCancel', scopedRunId, [
      `UPDATE runtime_runs
          SET status = 'cancelled', error = NULL, finished_at = COALESCE(finished_at, now()), ${CLEAR_SLOT}
        WHERE id = $1 AND status <> 'completed' AND NOT ${LIMIT_ENDED}`,
      [scopedRunId],
    ]);
    await this.clearWaits('runUnwoundByCancel', scopedRunId);
  }

  /** Whether the run's row reads cancelled — the one answer to whether a cancel has landed, on either rail. */
  async isCancelled(scopedRunId: string): Promise<boolean> {
    return (await this.runStatus(scopedRunId)) === 'cancelled';
  }

  async isStopped(scopedRunId: string): Promise<boolean> {
    try {
      const rows: unknown[] = await this.dataSource.query(
        `SELECT 1 FROM runtime_runs WHERE id = $1 AND (status = 'cancelled' OR ${LIMIT_ENDED})`,
        [scopedRunId],
      );
      return rows.length > 0;
    } catch (err) {
      // Fail open: a history read must never stop or fail a run that nobody ended.
      this.logger.warn(`run history isStopped failed for ${scopedRunId}: ${errorMessage(err)}`);
      return false;
    }
  }

  async chargeSubWorkflowCall(
    rootRunId: string,
    callKey: string,
    max: number,
    lineage: readonly string[],
  ): Promise<boolean> {
    try {
      return await this.dataSource.manager.transaction(async (em) => {
        await lockRunRow(em, rootRunId);
        const [charge] = await rawQuery<{ allowed: boolean }>(
          em,
          `WITH charged AS (
             INSERT INTO runtime_sub_workflow_charges (root_run_id, call_key, allowed, lineage)
             SELECT $1::varchar, $2::varchar, count(*) < $3::int, $4::varchar[]
               FROM runtime_sub_workflow_charges WHERE root_run_id = $1::varchar AND allowed
             ON CONFLICT (root_run_id, call_key) DO NOTHING
             RETURNING allowed
           )
           SELECT allowed FROM charged
           UNION ALL
           SELECT allowed FROM runtime_sub_workflow_charges WHERE root_run_id = $1::varchar AND call_key = $2::varchar
           LIMIT 1`,
          [rootRunId, callKey, max, lineage],
        );
        return charge!.allowed;
      });
    } catch (err) {
      if (isForeignKeyViolation(err))
        throw new Error(`run ${rootRunId} has no row to charge a sub-workflow call to`);
      throw err;
    }
  }

  async forgetSubWorkflowCharges(rootRunId: string, runId: string): Promise<void> {
    await this.dataSource.manager.transaction(async (em) => {
      await lockRunRow(em, rootRunId);
      await em.query(
        `DELETE FROM runtime_sub_workflow_charges WHERE root_run_id = $1::varchar AND $2::varchar = ANY(lineage)`,
        [rootRunId, runId],
      );
    });
  }

  async chargeRunStep(
    rootRunId: string,
    maxSteps: number | null,
    maxActiveSeconds: number | null,
  ): Promise<'steps' | 'active_seconds' | null> {
    const floor = maxActiveSeconds === null ? null : await this.inFlightFloor();
    const charged = await rawMutateReturning<{ steps_used: number }>(
      this.dataSource.manager,
      `UPDATE runtime_runs r SET steps_used = r.steps_used + 1
        WHERE r.id = $1 AND ($2::int IS NULL OR r.steps_used < $2::int)
          AND ($3::int IS NULL OR ${activeSince('r', '$4')} >= now() - make_interval(secs => $3::int))
        RETURNING r.steps_used`,
      [rootRunId, maxSteps, maxActiveSeconds, floor],
    );
    if (charged.length === 1) return null;
    const [root] = await rawQuery<{ steps_used: number }>(
      this.dataSource.manager,
      `SELECT steps_used FROM runtime_runs WHERE id = $1`,
      [rootRunId],
    );
    // Fails closed, as a sub-workflow charge does: a step its root has no row for is never run uncounted.
    if (!root) throw new Error(`run ${rootRunId} has no row to charge a step to`);
    return maxSteps !== null && root.steps_used >= maxSteps ? 'steps' : 'active_seconds';
  }

  async runTreeResuming(rootRunId: string): Promise<void> {
    try {
      // Under the root's own lock, as every change to a run's waits takes it first.
      await this.dataSource.manager.transaction(async (em) => {
        await lockRunRow(em, rootRunId);
        await em.query(
          `UPDATE runtime_runs r SET active_since = now()
            WHERE r.id = $1 AND r.status IN ('running', 'waiting') AND NOT ${treeInFlight('r')}`,
          [rootRunId],
        );
      });
    } catch (err) {
      // Fails open, as every history write does: the run goes on, its clock unmoved.
      this.logger.warn(`run history runTreeResuming failed for ${rootRunId}: ${errorMessage(err)}`);
    }
  }

  /** This process's start by the database's clock: time in flight never counts from before it, so a restart's downtime never does. */
  inFlightFloor(): Promise<Date> {
    this.floor ??= rawQuery<{ now: Date }>(this.dataSource.manager, 'SELECT now() AS now').then(
      ([row]) => row!.now,
      (err: unknown) => {
        this.floor = null;
        throw err;
      },
    );
    return this.floor;
  }

  onModuleInit(): Promise<unknown> {
    return this.inFlightFloor();
  }

  async runStatus(scopedRunId: string): Promise<RuntimeRunStatus | null> {
    try {
      const rows: Array<{ status: RuntimeRunStatus }> = await this.dataSource.query(
        `SELECT status FROM runtime_runs WHERE id = $1`,
        [scopedRunId],
      );
      return rows[0]?.status ?? null;
    } catch (err) {
      // Fail open: a history read must never stop or fail a run that nobody ended.
      this.logger.warn(`run history runStatus failed for ${scopedRunId}: ${errorMessage(err)}`);
      return null;
    }
  }

  /** When a run started and the workflow it is of; null when that can't be read. */
  async runFacts(scopedRunId: string): Promise<{ startedAt: Date; workflowId: string | null } | null> {
    try {
      const [row] = await rawQuery<{ startedAt: Date; workflowId: string | null }>(
        this.dataSource.manager,
        `SELECT started_at AS "startedAt", workflow_id AS "workflowId" FROM runtime_runs WHERE id = $1`,
        [scopedRunId],
      );
      return row ?? null;
    } catch (err) {
      this.logger.warn(`reading when run ${scopedRunId} started failed: ${errorMessage(err)}`);
      return null;
    }
  }

  /** The steps of a run that ended which are at work still, as a cancel lets them be, by id; one that the service went down with is none. */
  async stillAtWork(scopedRunId: string): Promise<string[]> {
    const rows = await rawQuery<{ node_id: string }>(
      this.dataSource.manager,
      `SELECT node_id FROM runtime_run_steps
        WHERE run_id = $1 AND status = 'running' AND ($2::bigint IS NULL OR COALESCE(begun_in, 0) >= $2::bigint)
        GROUP BY node_id ORDER BY min(started_at)`,
      [scopedRunId, this.ends.thisStart],
    );
    return rows.map(({ node_id }) => node_id);
  }

  /** The outputs a run's row holds; throws when they can't be read. */
  async runOutputs(scopedRunId: string): Promise<Record<string, unknown>> {
    const [row] = await rawQuery<{ outputs: Record<string, unknown> | null }>(
      this.dataSource.manager,
      `SELECT outputs FROM runtime_runs WHERE id = $1`,
      [scopedRunId],
    );
    return row?.outputs ?? {};
  }

  // Steps an earlier start left at work that a run which started over had no use for. They get no `finished_at`: when each ended is unknown, and UncleanEnds reads one as a round that ended by itself.
  private async endCutOffSteps(op: string, scopedRunId: string): Promise<void> {
    await this.write(op, scopedRunId, [
      `UPDATE runtime_run_steps SET status = 'error', error = $2, continued = true, next_try_at = NULL
        WHERE run_id = $1 AND status = 'running' AND COALESCE(begun_in, 0) < $3::bigint`,
      [scopedRunId, CUT_OFF_STEP_ERROR, this.ends.thisStart],
    ]);
  }

  private async clearWaits(op: string, scopedRunId: string): Promise<void> {
    try {
      await clearStepWaits(this.dataSource.manager, scopedRunId);
    } catch (err) {
      this.logger.warn(`run history ${op} failed for ${scopedRunId}: ${errorMessage(err)}`);
    }
  }

  private async writeWait<T = unknown>(
    op: string,
    scopedRunId: string,
    write: (em: EntityManager) => Promise<T>,
  ): Promise<T | null> {
    try {
      return await withWaitLock(this.dataSource.manager, scopedRunId, write);
    } catch (err) {
      this.logger.warn(`run history ${op} failed for ${scopedRunId}: ${errorMessage(err)}`);
      return null;
    }
  }

  private async write<T = unknown>(
    op: string,
    scopedRunId: string,
    [sql, params]: [string, unknown[]],
    failOpen = true,
    em: EntityManager = this.dataSource.manager,
  ): Promise<T | null> {
    try {
      return await em.query<T>(sql, params);
    } catch (err) {
      if (!failOpen) throw err;
      this.logger.warn(`run history ${op} failed for ${scopedRunId}: ${errorMessage(err)}`);
      return null;
    }
  }
}

/** Take a run's own row lock, which every change to its waits holds; run it first in its transaction. */
export async function lockRunRow(em: EntityManager, scopedRunId: string): Promise<void> {
  await em.query(`SELECT 1 FROM runtime_runs WHERE id = $1 FOR NO KEY UPDATE`, [scopedRunId]);
}

/** Run `write` holding the run's lock, deriving nothing — for a change that parks or unparks no step. */
export function withRunLock<T>(
  manager: EntityManager,
  scopedRunId: string,
  write: (em: EntityManager) => Promise<T>,
): Promise<T> {
  return manager.transaction(async (em) => {
    await lockRunRow(em, scopedRunId);
    return write(em);
  });
}

/** Change a run's step waits under its lock, then re-derive its status (`waiting` while any step is parked) and slot. */
export function withWaitLock<T>(
  manager: EntityManager,
  scopedRunId: string,
  write: (em: EntityManager) => Promise<T>,
): Promise<T> {
  return manager.transaction(async (em) => {
    await lockRunRow(em, scopedRunId);
    const result = await write(em);
    await deriveRunWait(em, scopedRunId);
    return result;
  });
}

// The run's one UPDATE under lockRunRow (row 11): a second would re-check its workflow and environment keys after the run lock.
async function deriveRunWait(
  em: EntityManager,
  scopedRunId: string,
  decision: { by: string; at: Date } | null = null,
): Promise<void> {
  // The slot mirrors the headline wait an older image can answer, and its latest decision: never one received on its own topic.
  await em.query(
    `UPDATE runtime_runs r
          SET status = CASE WHEN EXISTS (
                SELECT 1 FROM runtime_run_steps s WHERE s.run_id = r.id AND ${parkedStep('s')}
              ) THEN 'waiting' ELSE 'running' END,
              (waiting_node_id, waiting_topic, waiting_since, waiting_timeout_at) = (
                SELECT s.node_id, s.waiting_topic, s.waiting_since, s.waiting_timeout_at
                  FROM runtime_run_steps s
                 WHERE s.run_id = r.id AND ${parkedStep('s')} AND s.delivery_topic IS NULL
                 ORDER BY s.waiting_topic LIKE $2 || '%', s.waiting_timeout_at NULLS LAST, s.step_key
                 LIMIT 1
              ),
              decided_by = CASE WHEN r.decided_at > $4::timestamptz THEN r.decided_by ELSE COALESCE($3::uuid, r.decided_by) END,
              decided_at = GREATEST(r.decided_at, $4::timestamptz)
        WHERE r.id = $1 AND r.status IN ('running', 'waiting')`,
    [scopedRunId, TIMER_TOPIC_SQL_PREFIX, decision?.by ?? null, decision?.at ?? null],
  );
}

/** Under {@link lockRunRow}: whether a run that took no step, ended in error or left running with no workflow, runs again from now with `plan`, `limits` and the variables in `meta`; a dry run, or one of another workflow or environment, does not. */
export async function rearmUnstarted(
  em: EntityManager,
  scopedRunId: string,
  plan: unknown,
  meta: RunStartMeta,
  limits: RunLimits | null = null,
): Promise<boolean> {
  // Its workflow and environment keys stay as they are, so the update never reaches either row (row 11).
  const rearmed = await rawMutate(
    em,
    `UPDATE runtime_runs
        SET status = 'running', error = NULL, outputs = NULL, finished_at = NULL, started_at = now(), start_data = NULL,
            plan_id = $2, plan = CAST($3 AS json), source = $4, environment = $5, workflow_version_id = $6,
            review_id = $7, limits = CAST($10 AS json), vars = CAST($11 AS jsonb), active_since = NULL,
            failure_counted = false, ${CLEAR_SLOT},
            started_by_kind = CASE WHEN parent_run_id IS NULL THEN $12::varchar ELSE started_by_kind END,
            started_by_id = CASE WHEN parent_run_id IS NULL THEN $13::uuid ELSE started_by_id END,
            started_by_name = CASE WHEN parent_run_id IS NULL THEN $14::varchar ELSE started_by_name END
      WHERE id = $1 AND status IN ('error', 'running') AND NOT dry_run AND ${NO_STEP}
        AND workflow_id IS NOT DISTINCT FROM $8 AND environment_id IS NOT DISTINCT FROM $9`,
    [
      scopedRunId,
      planIdOf(plan),
      planJson(plan),
      meta.source ?? null,
      meta.environment ?? null,
      meta.workflowVersionId ?? null,
      meta.reviewId ?? null,
      meta.workflowId ?? null,
      meta.environmentId ?? null,
      limits ? JSON.stringify(limits) : null,
      meta.vars ? JSON.stringify(meta.vars) : null,
      meta.startedBy?.kind ?? null,
      meta.startedBy?.id ?? null,
      meta.startedBy?.name ?? null,
    ],
  );
  return rearmed === 1;
}

/** Under {@link lockRunRow}: a run whose workflow was never saved reads as refused, for `reason`, so a resend of its id takes it over; the run it would have run again can be run again. */
export async function refuseUnstarted(
  em: EntityManager,
  scopedRunId: string,
  reason: string,
  startData: KeptStart | null,
): Promise<void> {
  await em.query(
    `UPDATE runtime_runs SET status = 'error', error = $2, plan = NULL, outputs = NULL, finished_at = now(), again_of = NULL,
            start_data = CAST($3 AS json), ${CLEAR_SLOT}
      WHERE id = $1 AND status = 'running' AND ${NO_STEP}`,
    [
      scopedRunId,
      whole(`${REFUSED_RUN_ERROR_PREFIX}${reason}`),
      startData ? JSON.stringify(startData) : null,
    ],
  );
}

/** A run that runs another again: `idle` where it was cancelled before it began a step itself, `unbegun` where it failed before any. */
export interface NewerRun {
  id: string;
  run_id: string;
  idle: boolean;
  unbegun: boolean;
}

/** The run that runs `scopedRunId` again. */
export async function runAgainOf(em: EntityManager, scopedRunId: string): Promise<NewerRun | null> {
  const [row] = await rawQuery<NewerRun>(
    em,
    `SELECT id, run_id, ${cancelledIdleSql('runtime_runs')} AS idle, status = 'error' AND ${NO_STEP} AS unbegun
       FROM runtime_runs WHERE again_of = $1`,
    [scopedRunId],
  );
  return row ?? null;
}

/** Leaves the run that `scopedRunId` was to run again to be run again by another: `scopedRunId` ended before it did anything. */
export async function forgetAgain(em: EntityManager, scopedRunId: string): Promise<void> {
  await em.query(
    `UPDATE runtime_runs SET again_of = NULL, start_data = json_build_object('again_of', again_of)
      WHERE id = $1 AND again_of IS NOT NULL AND ((status = 'error' AND ${NO_STEP}) OR ${cancelledIdleSql('runtime_runs')})`,
    [scopedRunId],
  );
}

/** What was kept of the run `scopedRunId`, which never began; null where nothing was. */
export async function keptStartOf(em: EntityManager, scopedRunId: string): Promise<KeptStart | null> {
  const [row] = await rawQuery<{ start_data: KeptStart | null }>(
    em,
    `SELECT start_data FROM runtime_runs WHERE id = $1`,
    [scopedRunId],
  );
  return row?.start_data ?? null;
}

/** Mark a non-terminal run `cancelled` and unpark its steps; run it holding {@link lockRunRow}. */
export async function recordCancel(em: EntityManager, scopedRunId: string): Promise<void> {
  // The WHERE guard is what stops a cancel racing a natural finish from rewriting the outcome.
  await em.query(
    `UPDATE runtime_runs SET status = 'cancelled', finished_at = now(), ${CLEAR_SLOT}
      WHERE id = $1 AND status IN ('running', 'waiting')`,
    [scopedRunId],
  );
  // A claim stays: the run may already have taken its decision, and only that wait's resume knows.
  await em.query(`UPDATE runtime_run_steps SET ${END_WAIT} WHERE run_id = $1 AND waiting_topic IS NOT NULL`, [
    scopedRunId,
  ]);
}

/** Under {@link lockRunRow}, once a stop is decided there: end the run as an error saying which limit, and unpark its steps. */
export async function recordStop(em: EntityManager, scopedRunId: string, message: string): Promise<void> {
  await em.query(
    `UPDATE runtime_runs SET status = 'error', error = $2, finished_at = now(), ${CLEAR_SLOT}
      WHERE id = $1 AND status IN ('running', 'waiting')`,
    [scopedRunId, message],
  );
  await em.query(`UPDATE runtime_run_steps SET ${END_WAIT} WHERE run_id = $1 AND waiting_topic IS NOT NULL`, [
    scopedRunId,
  ]);
}

/** The runs `scopedRunId` called, and the runs they called, that are still running or waiting. */
export async function descendantsInFlight(em: EntityManager, scopedRunId: string): Promise<string[]> {
  const rows = await rawQuery<{ id: string }>(
    em,
    `WITH RECURSIVE tree AS (
       SELECT id, status FROM runtime_runs WHERE parent_run_id = $1
       UNION ALL
       SELECT r.id, r.status FROM runtime_runs r JOIN tree t ON r.parent_run_id = t.id
     )
     SELECT id FROM tree WHERE status IN ('running', 'waiting')`,
    [scopedRunId],
  );
  return rows.map((row) => row.id);
}

// Under the workspace's admission lock, with the runs just recorded among them: refuse them, rolling the inserts back, past either cap; a run counts as running while a lane of its tree is in flight.
async function assertWorkspaceRoom(
  em: EntityManager,
  workspace: string | null,
  userId: string,
  caps: WorkspaceRunLimits,
): Promise<void> {
  const held = `FROM runtime_runs r
    WHERE r.parent_run_id IS NULL AND r.status IN ('running', 'waiting')
      AND (r.org_id = $1::uuid OR ($1::uuid IS NULL AND r.org_id IS NULL AND r.user_id = $2::uuid))`;
  const [{ unfinished }] = (await rawQuery<{ unfinished: number }>(
    em,
    `SELECT count(*)::int AS unfinished ${held}`,
    [workspace, userId],
  )) as [{ unfinished: number }];
  const running = caps[WORKSPACE_RUNNING_RUNS];
  // Only once there are more unfinished runs than may run is it worth asking which are in flight.
  if (running !== null && unfinished > running) {
    const [{ busy }] = (await rawQuery<{ busy: number }>(
      em,
      `SELECT count(*)::int AS busy FROM (SELECT 1 ${held} AND ${treeInFlight('r')} LIMIT ($3::bigint + 1)) b`,
      [workspace, userId, running],
    )) as [{ busy: number }];
    if (busy > running) throw workspaceRunLimit(WORKSPACE_RUNNING_RUNS, running);
  }
  const most = caps[WORKSPACE_UNFINISHED_RUNS];
  if (most !== null && unfinished > most) throw workspaceRunLimit(WORKSPACE_UNFINISHED_RUNS, most);
}

/** End every wait still set on a run's steps, and any claim on them. */
export async function clearStepWaits(em: EntityManager, scopedRunId: string): Promise<void> {
  await em.query(
    `UPDATE runtime_run_steps SET ${CLEAR_WAIT} WHERE run_id = $1 AND waiting_topic IS NOT NULL`,
    [scopedRunId],
  );
}

function planIdOf(plan: unknown): string {
  const id = plan !== null && typeof plan === 'object' ? (plan as { id?: unknown }).id : undefined;
  return cutText(typeof id === 'string' && id ? id : 'plan', 200);
}

/** A value as it is stored: itself when it fits the cap, else a {@link TruncatedValue} keeping its head. */
function cappedValue(value: unknown): unknown {
  const raw = JSON.stringify(value ?? null);
  if (raw === undefined) return null;
  return raw.length <= MAX_STORED_JSON_CHARS ? (value ?? null) : headOf(raw);
}

const headOf = (raw: string): TruncatedValue => ({
  truncated: true,
  size_chars: raw.length,
  max_chars: MAX_STORED_JSON_CHARS,
  preview: cutText(raw, TRUNCATED_HEAD_CHARS),
});

const fits = (value: unknown): boolean => JSON.stringify(value).length <= MAX_STORED_JSON_CHARS;

/** What a failed step handed on, made to fit as {@link cappedValue} asks: an agent's steps go first, kept as their head, then the ends of its text and of the error. */
function fittingHandedOn(handedOn: HandedOn): HandedOn {
  if (fits(handedOn)) return handedOn;
  const { steps } = handedOn;
  const kept: HandedOn = { ...handedOn, ...(steps && { steps: headOf(JSON.stringify(steps)) }) };
  for (let most = MAX_STORED_JSON_CHARS; most > 0 && !fits(kept); most = Math.floor(most / 2)) {
    if (kept.text !== undefined) kept.text = cutText(kept.text, most);
    kept.error = { message: cutText(kept.error.message, most) };
  }
  return kept;
}

/** A value to show while its run goes on: itself when it would be stored whole, else the head of its JSON. */
export function headWhenLarge(value: unknown): unknown {
  const stored = cappedValue(value);
  const cut = stored === value ? null : truncatedValueOf(stored);
  return cut ? cut.preview : value;
}

/** JSON for storage, size-capped and whole — an oversized payload keeps a head, never a failed write. */
function cappedJson(value: unknown): string {
  return wholeJson(cappedValue(value));
}

// What each called plan is stored as: each call of a workflow in a loop is recorded with the one plan they share.
const calledTexts = new WeakMap<DagPlan, string>();

function planJson(plan: unknown, called = false): string {
  if (!isPlan(plan)) return cappedJson(plan);
  if (!called) return planText(plan, false);
  let text = calledTexts.get(plan);
  if (text === undefined) calledTexts.set(plan, (text = planText(plan, true)));
  return text;
}

const isPlan = (plan: unknown): plan is DagPlan => Array.isArray((plan as Partial<DagPlan> | null)?.nodes);

// A plan no run may start on isn't kept; one too large to keep whole still names its steps.
function planText(plan: DagPlan, called: boolean): string {
  if (!called && planRefusal(plan)) return JSON.stringify({ truncated: true });
  return wholeJson({ ...(cappedValue(plan) as object), step_names: stepNamesIn(plan) });
}

function stepNamesIn(plan: DagPlan): Record<string, string> {
  const names = new Map<string, string>();
  const open = [plan];
  for (let next = open.pop(); next; next = open.pop()) {
    for (const node of next.nodes) {
      if (node.name) names.set(node.id, node.name);
      open.push(...childPlans(node));
    }
  }
  return Object.fromEntries(names);
}

/** The start of the name of the step a node is, as the plan its run was recorded with has it; null where that names none. */
export function stepNameIn(stepNames: unknown, nodeId: string): string | null {
  if (stepNames === null || typeof stepNames !== 'object' || !Object.hasOwn(stepNames, nodeId)) return null;
  const name = (stepNames as Record<string, unknown>)[nodeId];
  return typeof name === 'string' ? nameSaid(name) : null;
}

/** The run's outputs map, capped PER STEP — one oversized value must never take the whole map down. */
function cappedOutputsJson(outputs: unknown): string {
  if (outputs === null || typeof outputs !== 'object' || Array.isArray(outputs)) return cappedJson(outputs);
  const capped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(outputs)) capped[key] = cappedValue(value);
  return wholeJson(capped);
}

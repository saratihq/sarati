import { randomUUID } from 'node:crypto';

import { Inject, Injectable, Logger, Optional, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { LessThan, type DataSource, type EntityManager, type FindOptionsSelect } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { NAME_CHARS_READ, nameSaid } from '../common/said';
import { SHUTDOWN_WAIT_MS, ShutdownDeadline, ShuttingDown } from '../common/shutdown-deadline';
import { nodeIdProblem, sizeProblem, validateAuthoredIr, wrongIdIn } from '../compose/author-validation';
import { varsUsedByAgent } from '../compiler/vars-used';
import { ComposeCatalogService } from '../compose/compose-catalog.service';
import { POSITION_PATH } from '../compose/compose-merge';
import type { EnvConfig } from '../config/env.config';
import { refusedKeyIn, refusedKeysToldTo, storedRefusedKey } from '../connections/refused-key';
import { isIdShape } from '../database/ids';
import {
  ENDED_RUN_STATUSES,
  RuntimeRunEntity,
  RuntimeRunStepEntity,
} from '../database/entities/runtime-run.entity';
import type { RunSource } from '../database/entities/runtime-run.entity';
import type { Maker } from '../database/entities/made-by';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import {
  decideRunLimits,
  ENTITLEMENTS_PROVIDER,
  type EntitlementsProvider,
} from '../entitlements/entitlements';
import {
  isRunLimitReached,
  activeTimeLimitReached,
  maxRunningTests,
  recordedRunLimit,
  type DecidedRunLimits,
  type RunLimits,
} from '../entitlements/run-limits';
import { isDurableCancellation, isUnknownDurableRun } from '../dbos/dbos-durable-step';
import { DbosRuntime, type DurableRun } from '../dbos/dbos-runtime';
import { callInStep } from '../dbos/runs-under-way';
import {
  isValueMissing,
  type PlacedValues,
  type ValuePlace,
  valuesAt,
  valuesFor,
  valuesGiven,
  valuesSet,
} from '../environments/run-values';
import { computeDiff } from '../ir/diff';
import { deepEqual, type WorkflowIR } from '../ir/models';
import { recordedMarkerOf } from '../providers/dry-run-marker';
import { PassThroughDurableStep, RunCancelledError } from '../providers/durable-step';
import type { AgentWorkflowCatalog } from '../runtime/agent';
import { AgentStepBus } from '../runtime/agent-step-bus';
import type { RunOptions } from '../runtime/base-plan-interpreter';
import { DagInterpreter } from '../runtime/dag-interpreter';
import { HeldData, heldIn, type HeldRun } from '../runtime/held-data';
import type { DagAgentNode, DagPlan } from '../runtime/dag-plan';
import type { DryRun } from '../runtime/dry-run';
import { rawQuery } from '../database/raw-query';
import {
  CANCELLED_STEP_ERROR,
  CUT_OFF_STEP_ERROR,
  descendantsInFlight,
  type KeptStart,
  keptStartOf,
  lockRunRow,
  overActiveTime,
  PARKED_STEP,
  parkedStep,
  rearmUnstarted,
  recordCancel,
  recordStop,
  REFUSED_RUN_ERROR_PREFIX,
  refuseUnstarted,
  type NewerRun,
  runAgainOf,
  RunRecorderService,
  stepNameIn,
  type RunAdmission,
  type RunStartMeta,
  truncatedValueOf,
  withRunLock,
} from '../runtime/run-recorder.service';
import { takesVariables, withoutVariables, withVariables } from '../runtime/run-names';
import type { RunMeter } from '../runtime/run-meter';
import type { SubWorkflowRunner } from '../runtime/sub-workflow-runner';
import type { PolicySubject } from '../policy/policy.service';
import { RuntimeCompiler } from '../runtime/runtime-compiler';
import type { TakenOver } from '../runtime/taken-over';
import type { Answer } from '../runtime/run-answers';
import type { RunHandle, RunNode, RunOutcome, RunPlan, RunResult, RunStatus } from '../runtime/run-plan';
import { extractChatReply } from '../runtime/terminal-output';
import { isTimerWait, TIMER_TOPIC_SQL_PREFIX } from '../runtime/timer-wait';
import { eventMessage } from '../runtime/event-wait';
import { type CalledRunsData, heldBytes, startHeldBytes } from '../runtime/stored-data';
import { planRefusal } from '../runtime/plan-size';
import type { VariableValue } from '../runtime/variable-rules';
import { runBegins } from '../tracing/load';
import {
  reachesRun,
  runReachSql,
  seesOwnRun,
  STARTED_BY_CALLER_SQL,
  VISIBLE_RUN_SQL,
  visibleRunParams,
  type RunAccess,
} from './run-access';
import {
  loopNames,
  type LoopRounds,
  loopRounds,
  loopsEnded,
  planInRow,
  type RoundsAsked,
} from './loop-rounds';
import { notByAKey, SAMPLE_ORDER, sampleSource } from './run-history';
import { failedNodeIdOf, type RunFailureDetails } from './run-failure';
import { RunningTests } from './running-tests';
import { seesSteps, type TeamRunTold, toldErrors, toldInstead, whyLess } from './team-run-view';
import {
  claimKey,
  claimLeads,
  claimWaits,
  type Decider,
  decidersOf,
  aimedAt,
  DECISION_MARGIN_SECONDS,
  lateRefusal,
  noWaitOn,
  parkedSteps,
  receiveKey,
  receiveMates,
  runWaitingOf,
  type RunWaiting,
  stepWaitingOf,
  stillInTime,
  timerTopicRefusal,
  unclaimWaits,
  waitFor,
} from './run-waits';
import { shownEmailSql } from '../accounts/deleted-user';
import { cutText } from '../common/whole-json';

/** ~2KB cap for the per-step `output_preview` the runs panel renders. */
const OUTPUT_PREVIEW_CHARS = 2_048;

/** A run's stored outputs as sample data, each the whole answer; `shortened` names those kept only as their head. */
export interface RunSample {
  run_id: string;
  finished_at: string | null;
  outputs: Record<string, unknown>;
  shortened: string[];
}

export interface RunDispatchOptions {
  externalUserId: string;
  runId?: string;
  initialScope?: Record<string, unknown>;
  /** TRUE PINNING: ephemeral `{ [nodeId]: output }` overrides — a pinned node replays instead of hitting the provider. */
  pins?: Record<string, unknown>;
  /** The workflow this run executes — recorded for the runs panel (already validated). */
  workflowId?: string | null;
  /** The exact version this run executes (env-pointer resolution at fire time); null for raw plans. */
  workflowVersionId?: string | null;
  /** What started the run (defaults to 'api' — a raw plan over HTTP). */
  source?: RunSource;
  /** Per-env connection scoping: env NAME snapshot; unset = Default → personal. */
  environment?: string | null;
  environmentId?: string | null;
  orgId?: string | null;
  /** The review this run tests (recorded when source='review_test'). */
  reviewId?: string | null;
  /** Dry run (preview): no state-changing external call fires; forced onto the in-process path. */
  dryRun?: DryRun;
  /** SCOPED `workflow:env:session` key the agent loop streams steps to; unset → no streaming. */
  chatChannelKey?: string | null;
  /** A document the caller wrote, which faces the author-time gate a commit does before it compiles. */
  authored?: boolean;
  /** Who or what started it, null for a trigger's; every way in has to say. */
  startedBy: Maker | null;
  /** The run this one runs again, by its scoped id. */
  againOf?: string;
  /** What it takes over from that run, to go on from where it stopped. */
  takenOver?: TakenOver;
  /** The values of the plan's variables that whoever starts it was shown: with others now it doesn't start. */
  variablesSeen?: Record<string, VariableValue>;
}

/** Dispatch options for the IR entry points, which additionally resolve the caller's org. */
export type IrRunOptions = RunDispatchOptions & { activeOrgId?: string | null };

/** What an entry point asks to run: a raw client-supplied plan, or a workflow document. */
export type PlanSource = { plan: RunPlan } | { ir: WorkflowIR };

/** Who tests a step, and in which workspace. */
interface TestedBy {
  externalUserId: string;
  activeOrgId?: string | null;
  /** The person signed in, who is told which of their own keys it failed for; none for a key or an agent. */
  signedIn?: string | null;
}

/** Read options for {@link RunsService.getRun}. */
export interface GetRunOptions {
  /** Default true. False withholds every payload (the run's `outputs`, a step's `output` and `output_preview`) from the read itself. */
  includeStepOutputs?: boolean;
}

/** What one step of a run returned, as run detail carries it. */
export interface StepOutput {
  step_key: string;
  output: unknown;
  output_preview: string | null;
  /** Too large to store whole: `output_preview` is the head, and this says what was cut. */
  output_truncated: { size_chars: number; max_chars: number } | null;
}

/** A run another one runs again, or the other way round. */
export interface RunLink {
  /** Null once it is deleted. */
  run_id: string | null;
  status: string | null;
  started_at: string | null;
}

/** One end of a sub-workflow call, as run detail reports it. */
export interface SubWorkflowRunLink {
  run_id: string;
  /** The calling step's key — always the CHILD's, whichever end this link is. */
  step_key: string | null;
  /** The calling step's name; null for a run recorded before runs kept their steps' names. */
  step_name: string | null;
  workflow_id: string | null;
  workflow_name: string | null;
  status: string;
}

interface SubWorkflowRunRow {
  run_id: string;
  parent_step_key: string | null;
  workflow_id: string | null;
  workflow_name: string | null;
  status: string;
  step_names: unknown;
}

interface InboxRow {
  id: string;
  run_id: string;
  workflow_id: string | null;
  workflow_name: string | null;
  step_key: string;
  node_id: string;
  step_name: string | null;
  waiting_topic: string;
  delivery_topic: string | null;
  claimed_at: Date | null;
  waiting_since: Date | null;
  waiting_timeout_at: Date | null;
  triggered_by: string;
  triggered_by_email: string | null;
  triggered_by_name: string | null;
}

// Waits sharing one receive take one decision, so they are one entry with no step to name.
function inboxEntries(rows: InboxRow[]): Array<Record<string, unknown>> {
  const entries = new Map<string, InboxRow[]>();
  for (const r of rows) {
    const key = receiveKey(r.id, r.step_key, r.waiting_topic, r.delivery_topic);
    entries.set(key, [...(entries.get(key) ?? []), r]);
  }
  const takesDecisions = Date.now() + DECISION_MARGIN_SECONDS * 1000;
  const open = (r: InboxRow): boolean =>
    r.claimed_at === null && (!r.waiting_timeout_at || r.waiting_timeout_at.getTime() > takesDecisions);
  return [...entries.values()]
    .filter((members) => members.every(open))
    .map((members) => {
      const [first] = members as [InboxRow];
      const alone = members.length === 1;
      const timeouts = members.flatMap((m) => (m.waiting_timeout_at ? [m.waiting_timeout_at.getTime()] : []));
      return {
        // The UNIQUE run handle the client echoes back to resume/view — unlike the caller-suppliable run_id.
        id: first.id,
        run_id: first.run_id,
        workflow_id: first.workflow_id,
        workflow_name: first.workflow_name,
        step_key: alone ? first.step_key : null,
        node_id: alone ? first.node_id : null,
        step_name: alone && first.step_name !== null ? nameSaid(first.step_name) : null,
        waits: members.length,
        topic: first.waiting_topic,
        waiting_since: first.waiting_since?.toISOString() ?? null,
        timeout_at: timeouts.length > 0 ? new Date(Math.min(...timeouts)).toISOString() : null,
        triggered_by: {
          id: first.triggered_by,
          email: first.triggered_by_email,
          name: first.triggered_by_name,
        },
      };
    });
}

type WaitTaken =
  | { refused: DomainError; decided: RuntimeRunStepEntity | undefined }
  | { waits: RuntimeRunStepEntity[]; claimedAt: Date };

function isTerminal(status: string): status is (typeof ENDED_RUN_STATUSES)[number] {
  return (ENDED_RUN_STATUSES as readonly string[]).includes(status);
}

// An ended workflow's result read now, while its run is locked: once the lock goes, retention may delete the workflow.
async function endedResult(run: DurableRun): Promise<DurableRun> {
  const result = run.result();
  await result.catch(() => undefined);
  return { result: () => result };
}

// The node a step key ends in: past the scopes it stands in, and without an agent's round and tool call.
const nodeIdIn = (stepKey: string): string => stepKey.slice(stepKey.lastIndexOf('/') + 1).split('#')[0]!;

function runLink(row: SubWorkflowRunRow, stepKey: string | null, stepNames: unknown): SubWorkflowRunLink {
  return {
    run_id: row.run_id,
    step_key: stepKey,
    step_name: stepKey === null ? null : stepNameIn(stepNames, nodeIdIn(stepKey)),
    workflow_id: row.workflow_id,
    workflow_name: row.workflow_name,
    status: row.status,
  };
}

function undeliveredIfUnknown(err: unknown): false {
  if (isUnknownDurableRun(err)) return false;
  throw err;
}

interface Decision {
  by: string;
  at: Date | null;
}

// A slot decision no step holds was made where steps did not keep their deciders, and only the slot knows who.
function unattributedDecisionOf(run: RuntimeRunEntity, steps: RuntimeRunStepEntity[]): Decision | null {
  if (!run.decidedBy) return null;
  const at = run.decidedAt?.getTime() ?? null;
  const held = steps.some((s) => s.decidedBy === run.decidedBy && (s.decidedAt?.getTime() ?? null) === at);
  return held ? null : { by: run.decidedBy, at: run.decidedAt };
}

function runDecisionOf(steps: RuntimeRunStepEntity[], unattributed: Decision | null): Decision | null {
  const decisions: Decision[] = steps
    .filter((s) => s.decidedBy !== null)
    .map((s) => ({ by: s.decidedBy!, at: s.decidedAt }));
  if (unattributed) decisions.push(unattributed);
  const [by, ...others] = new Set(decisions.map((d) => d.by));
  if (by === undefined || others.length > 0) return null;
  const at = Math.max(...decisions.map((d) => d.at?.getTime() ?? 0));
  return { by, at: at > 0 ? new Date(at) : null };
}

function decisionView(
  decision: Decision | null,
  deciders: Map<string, Decider>,
): { decided_by: Decider | null; decided_at: string | null } {
  return {
    decided_by: decision ? (deciders.get(decision.by) ?? null) : null,
    decided_at: decision?.at?.toISOString() ?? null,
  };
}

/** A run's detail shape: status + provenance + the per-step log. */
export type RunDetail = RunStatus & {
  /** The run this one runs again; its `run_id` is null once that run is deleted. */
  again_of: RunLink | null;
  /** The run that runs this one again; null while none does, or it was cancelled. */
  run_again: RunLink | null;
  /** The run that called this one, when a sub-workflow call started it. */
  called_by: SubWorkflowRunLink | null;
  /** The runs this one started by calling other workflows. */
  calls: SubWorkflowRunLink[];
  workflow_id: string | null;
  workflow_name: string | null;
  /** The exact version this run executed (env-pointer resolution) — null for raw plans. */
  workflow_version_id: string | null;
  /** The env the run executed under (historical name snapshot) — null = Default. */
  environment: string | null;
  environment_id: string | null;
  /** The variables the run was given as it started, by name; null for one that uses none, absent where a team key is not shown its steps. */
  variables?: Record<string, VariableValue> | null;
  source: string | null;
  /** Dry run (preview): this run fired no state-changing external call. */
  dry_run: boolean;
  duration_ms: number | null;
  /** The one person every decision on the run names, at the latest — null when they differ; each step carries its own. */
  decided_by: Decider | null;
  decided_at: string | null;
  /** A decision the run recorded that no step holds, made on a version before steps kept their deciders. */
  unattributed_decision: { decided_by: Decider | null; decided_at: string | null } | null;
  /** Set while the run is `waiting`: what it waits for, and until when. */
  waiting: RunWaiting | null;
  /** The names of the loops its steps ran in, by id; absent where the caller is not shown its steps. */
  loop_names?: Record<string, string>;
  /** Those of them known to have gone through all their rounds, by key (`each`, `each#811/line`); one that isn't named may still go on, or was cut off. */
  loops_ended?: string[];
  /** Set for a key or agent of a team workspace that is not shown the run whole: what it is told instead. */
  told?: TeamRunTold;
};

function childLists(node: RunNode): RunNode[][] {
  switch (node.kind) {
    case 'if':
      return [node.then, node.else ?? []];
    case 'forEach':
      return [node.body];
    case 'parallel':
      return node.branches;
    case 'action':
    case 'code':
      return [node.onErrorBranch ?? []];
    default:
      return [];
  }
}

function runPlanIds(nodes: RunNode[]): string[] {
  return nodes.flatMap((node) => [node.id, ...childLists(node).flatMap(runPlanIds)]);
}

const SHUTDOWN_POLL_MS = 25;

/** A run recorded and started on its rail; `outcome` settles as it ends, answered as a synchronous caller is. */
export interface AdmittedRun {
  runId: string;
  /** Asked `forHandle` by a caller who takes a handle instead once the service stops. */
  outcome: (forHandle?: boolean) => Promise<RunResult>;
}

/** What a run answered, by {@link extractChatReply}; `ended` false when its Reply step did while the run goes on. */
export interface RunAnswer {
  run_id: string;
  answer: unknown;
  ended: boolean;
}

/** A run whose caller waits for its answer. */
export interface AnsweringRun {
  runId: string;
  /** Settles as its Reply step has answered, else as the run ends; asked once, `forHandle` as `outcome` is. */
  answer: (forHandle?: boolean) => Promise<RunAnswer>;
}

function placeOf(meta: Pick<RunStartMeta, 'orgId' | 'environment' | 'environmentId'>): ValuePlace {
  return {
    orgId: meta.orgId ?? null,
    environment: meta.environment ?? null,
    environmentId: meta.environmentId ?? null,
  };
}

/** What the row of a called run lists: those it reads out of the variables it is given; null when it reads none. */
function variablesRead(
  { vars, allVars }: DagPlan,
  given: Record<string, VariableValue>,
): Record<string, VariableValue> | null {
  if (allVars) return given;
  return vars ? Object.fromEntries(vars.map(({ name }) => [name, given[name]!])) : null;
}

type PlanAdmission = RunAdmission & { plan: DagPlan };

interface PreparedAdmission {
  opts: RunDispatchOptions;
  admission: PlanAdmission;
  /** What it was counted as, once its admission recorded it. */
  held?: HeldRun;
  /** Why it can't start, where its id already holds a run: one that began answers as ever. */
  refusal?: DomainError;
}

function provenanceOf(opts: IrRunOptions): RunStartMeta {
  return {
    workflowId: opts.workflowId ?? null,
    source: opts.source ?? 'api',
    environment: opts.environment ?? null,
    environmentId: opts.environmentId ?? null,
    workflowVersionId: opts.workflowVersionId ?? null,
    reviewId: opts.reviewId ?? null,
    dryRun: Boolean(opts.dryRun),
    orgId: opts.orgId ?? opts.activeOrgId ?? null,
    startedBy: opts.startedBy,
  };
}

const startDataFrom = ({ againOf, initialScope, pins }: RunDispatchOptions): KeptStart =>
  againOf === undefined
    ? { scope: withoutVariables(initialScope ?? {}), ...(pins ? { pins } : {}) }
    : { again_of: againOf };

/** Refuses a run whose variables have other values than whoever starts it was shown. */
export const variablesChanged = (): DomainError =>
  new DomainError('A variable just changed. Look again before you run it.', 409, {
    code: 'run_again_variables_changed',
  });

/** What the caller of a run refused for its variables is told, for one recorded under `runId`. */
function refusedRun(err: DomainError, runId: string): DomainError {
  return new DomainError(`${REFUSED_RUN_ERROR_PREFIX}${err.message}`, err.status, {
    ...err.details,
    run_id: runId,
    failed_node_id: null,
    steps: [],
  });
}

interface InProcessRun {
  durable: PassThroughDurableStep;
  outcome: Promise<RunResult>;
}

// Under the run's lock: whether a stop still finds the run past the time it was admitted under, counted from no earlier than `floor`.
async function stillOverTime(em: EntityManager, scoped: string, floor: Date): Promise<boolean> {
  const rows = await rawQuery<{ id: string }>(
    em,
    `SELECT r.id FROM runtime_runs r WHERE r.id = $1 AND ${overActiveTime('r', '$2')}`,
    [scoped, floor],
  );
  return rows.length === 1;
}

interface EndedRow {
  status: string;
  error: string | null;
  limits: RunLimits | null;
}

// A run a limit ended reads so on its row whatever its workflow did after — a stop, or a refusal a crash kept DBOS from recording: its caller is told that limit.
function limitEnded(row: EndedRow | null): DomainError | null {
  return row?.status === 'error' ? recordedRunLimit(row.error, row.limits) : null;
}

/** The `code` a run's caller is answered with when its run id already holds a run it cannot start again. */
export const RUN_EXISTS = 'run_exists';

function alreadyRan(runId: string): DomainError {
  return new DomainError(`Run ${runId} already exists — run it again under a new run id`, 409, {
    code: RUN_EXISTS,
  });
}

/** Whether an admission was refused because its run id already holds a run it cannot start again. */
export function isRunExists(err: unknown): err is DomainError {
  return err instanceof DomainError && err.details?.code === RUN_EXISTS;
}

/**
 * Front door for executing a RunPlan: durably via DBOS when `DBOS_ENABLED`, else directly
 * through the interpreter (approvals then pause in-memory and die with the process).
 */
@Injectable()
export class RunsService implements OnApplicationShutdown {
  private readonly logger = new Logger(RunsService.name);
  private readonly dbosEnabled: boolean;
  /** In-process runs in flight, nested ones included: scoped run id → the step substrate `sendEvent` and `cancelRun` act on. */
  private readonly waiters = new Map<string, PassThroughDurableStep>();
  private readonly settling = new Map<string, number>();
  /** Top-level in-process runs in flight, by scoped run id: what shutdown waits for. */
  private readonly inProcess = new Map<string, InProcessRun>();
  /** Admissions under way: shutdown waits for each before DBOS stops. */
  private readonly admitting = new Set<Promise<unknown>>();
  private readonly tests = new RunningTests();
  private stopping = false;

  constructor(
    private readonly interpreter: DagInterpreter,
    private readonly compiler: RuntimeCompiler,
    private readonly dbos: DbosRuntime,
    config: ConfigService<{ env: EnvConfig }, true>,
    private readonly deadline: ShutdownDeadline,
    @InjectDataSource() @Optional() private readonly dataSource?: DataSource,
    @Optional() private readonly recorder?: RunRecorderService,
    @Optional() private readonly agentStepBus?: AgentStepBus,
    @Optional() private readonly catalog?: ComposeCatalogService,
    @Optional() @Inject(ENTITLEMENTS_PROVIDER) private readonly entitlements?: EntitlementsProvider,
    @Optional() private readonly held: HeldData = new HeldData(0),
  ) {
    this.dbosEnabled = config.get('env', { infer: true }).dbosEnabled;
  }

  /** Run a raw client-supplied `RunPlan` (POST /runs), lowered to a `DagPlan` for the one engine. */
  async run(plan: RunPlan, opts: RunDispatchOptions): Promise<RunResult> {
    const runId = opts.runId ?? randomUUID();
    return this.runExecutable(await this.compile({ plan }, opts, runId), { ...opts, runId });
  }

  /** Record as failed the run of an event that was given up before it could start, unless its id holds a run. */
  async recordGivenUp(opts: RunDispatchOptions & { runId: string }, reason: string): Promise<void> {
    const { externalUserId, runId } = opts;
    const scoped = this.scopedRunId(externalUserId, runId);
    const start = startDataFrom(opts);
    await this.recorder?.runRefused(scoped, runId, externalUserId, reason, provenanceOf(opts), false, start);
  }

  /** Whether a run started as `externalUserId` holds the id. */
  async holdsRun(externalUserId: string, runId: string): Promise<boolean> {
    if (!this.dataSource) throw new Error('no database to look for the run in');
    const id = this.scopedRunId(externalUserId, runId);
    return this.dataSource.manager.exists(RuntimeRunEntity, { where: { id } });
  }

  /** Admit a COMPILED `DagPlan` and wait for its outcome. */
  async runExecutable(plan: DagPlan, opts: RunDispatchOptions): Promise<RunResult> {
    return (await this.admit(plan, opts)).outcome();
  }

  /** Record a run and start it on its rail — a durable one's workflow persisted, so a crash after this resumes it; an id already holding a run starts nothing new, and none is admitted once shutdown has begun. */
  async admit(plan: DagPlan, opts: RunDispatchOptions): Promise<AdmittedRun> {
    const [started] = await this.admitTogether([{ plan, opts }]);
    if (started!.status === 'rejected') throw started!.reason;
    return started!.value;
  }

  /** {@link admit} for runs that start together or not at all: recorded, and counted against their workspaces' caps, as one; each then starts, or fails to, on its own. */
  admitTogether(
    runs: ReadonlyArray<{ plan: DagPlan; opts: RunDispatchOptions }>,
  ): Promise<Array<PromiseSettledResult<AdmittedRun>>> {
    if (this.stopping) return Promise.reject(new ShuttingDown());
    const admitting = this.admitNow(runs);
    this.admitting.add(admitting);
    const forget = (): void => {
      this.admitting.delete(admitting);
    };
    void admitting.then(forget, forget);
    return admitting;
  }

  private async admitNow(
    runs: ReadonlyArray<{ plan: DagPlan; opts: RunDispatchOptions }>,
  ): Promise<Array<PromiseSettledResult<AdmittedRun>>> {
    if (runs.length === 0) return [];
    const prepared = await this.withTheirVariables(await this.prepareAdmissions(runs));
    const recorded =
      this.recorder && !prepared.some(({ refusal }) => refusal)
        ? await this.recordWithRoom(this.recorder, prepared)
        : prepared.map(({ refusal }) => !refusal);
    return Promise.allSettled(
      prepared.map(async (run, i) => {
        try {
          return await this.startAdmitted(run, recorded[i]!);
        } catch (err) {
          run.held?.release();
          throw isValueMissing(err) ? refusedRun(err, run.admission.runId) : err;
        }
      }),
    );
  }

  // Counted as they are recorded, so an id already holding a run is never counted, and taken back when nothing is.
  private async recordWithRoom(
    recorder: RunRecorderService,
    prepared: PreparedAdmission[],
  ): Promise<boolean[]> {
    const starts = prepared.map(({ opts, admission: { scopedRunId, userId, plan, meta } }) => ({
      id: scopedRunId,
      workspace: heldIn(meta.orgId, userId),
      // A plan no run may start on is refused as it starts, so it holds nothing.
      size: planRefusal(plan)
        ? 0
        : startHeldBytes(
            { plan, pins: opts.pins, initialScope: opts.initialScope, takenOver: opts.takenOver },
            true,
          ),
    }));
    try {
      return await recorder.runsAdmitted(
        prepared.map(({ admission }) => admission),
        (recorded) => {
          const admitted = this.held.admit(starts.filter((_, i) => recorded[i]));
          prepared.filter((_, i) => recorded[i]).forEach((run, i) => (run.held = admitted[i]));
        },
      );
    } catch (err) {
      for (const run of prepared) run.held?.release();
      throw err;
    }
  }

  // What runs admitted together are admitted as: each its workspace, one for them all, and the limits asked for it there once.
  private async prepareAdmissions(
    runs: ReadonlyArray<{ plan: DagPlan; opts: RunDispatchOptions }>,
  ): Promise<PreparedAdmission[]> {
    const workspaces = await Promise.all(
      runs.map(({ opts }) =>
        this.recorder
          ? this.recorder.workspaceOf(opts.workflowId ?? null, opts.orgId ?? null)
          : Promise.resolve(opts.orgId ?? null),
      ),
    );
    const limits = await this.decideLimits(workspaces[0] ?? null);
    return runs.map(({ plan, opts }, i) => {
      const runId = opts.runId ?? randomUUID();
      const meta: RunStartMeta = {
        workflowId: opts.workflowId ?? null,
        workflowVersionId: opts.workflowVersionId ?? null,
        source: opts.source ?? 'api',
        environment: opts.environment ?? null,
        environmentId: opts.environmentId ?? null,
        reviewId: opts.reviewId ?? null,
        dryRun: Boolean(opts.dryRun),
        orgId: workspaces[i] ?? null,
        startedBy: opts.startedBy,
        againOf: opts.againOf ?? null,
      };
      const scopedRunId = this.scopedRunId(opts.externalUserId, runId);
      return { opts, admission: { scopedRunId, runId, userId: opts.externalUserId, plan, meta, limits } };
    });
  }

  // Each run with the values its plan names, read once for those that start together. One with a value missing starts none of them, and alone is recorded as refused; a failure to record that fails the admission (row 23).
  private async withTheirVariables(prepared: PreparedAdmission[]): Promise<PreparedAdmission[]> {
    const read = new Map<string, Promise<PlacedValues>>();
    const at = (place: ValuePlace): Promise<PlacedValues> => {
      const key = JSON.stringify(place);
      const values = read.get(key) ?? this.readValues(place);
      read.set(key, values);
      return values;
    };
    try {
      return await Promise.all(
        prepared.map(async (run) => {
          const { plan, meta } = run.admission;
          if (!plan.vars && !plan.allVars) return run;
          const place = placeOf(meta);
          const vars = valuesGiven(plan, place, await at(place));
          if (run.opts.variablesSeen && !deepEqual(vars, run.opts.variablesSeen)) throw variablesChanged();
          return {
            opts: { ...run.opts, initialScope: withVariables(run.opts.initialScope, vars) },
            admission: { ...run.admission, meta: { ...meta, vars } },
          };
        }),
      );
    } catch (err) {
      if (!isValueMissing(err) || prepared.length > 1) throw err;
      const [run] = prepared;
      const { scopedRunId, runId, userId, meta } = run!.admission;
      const message = `${REFUSED_RUN_ERROR_PREFIX}${err.message}`;
      const start = startDataFrom(run!.opts);
      const held =
        (await this.recorder?.runRefused(scopedRunId, runId, userId, message, meta, false, start)) === false;
      if (!held) throw refusedRun(err, runId);
      return [{ ...run!, refusal: err }];
    }
  }

  private readValues(place: ValuePlace): Promise<PlacedValues> {
    if (!this.dataSource) throw new Error('no database to read the variables from');
    return valuesAt(this.dataSource.manager, place);
  }

  // What a test of a step starts with: the sample it was sent, and Default's values for the variables `reads` says it is given.
  private async testScope(
    sample: Record<string, unknown>,
    reads: Pick<DagPlan, 'vars' | 'allVars'>,
    orgId: string | null | undefined,
  ): Promise<Record<string, unknown>> {
    if (!reads.vars?.length && !reads.allVars) return withoutVariables(sample);
    const place = placeOf({ orgId });
    return withVariables(sample, valuesGiven(reads, place, await this.readValues(place)));
  }

  // The variables a called run starts with: its caller's, and for those it reads that its caller lacks the values its run tree settled on, which are the ones of now where no run of it has read them yet.
  private async calledRunVariables(
    { vars = [], allVars }: DagPlan,
    callers: Record<string, VariableValue>,
    place: ValuePlace,
    tree: { root: string; data: CalledRunsData },
  ): Promise<Record<string, VariableValue>> {
    const lacking = vars.filter(({ name }) => !Object.hasOwn(callers, name));
    // A workflow in no workspace has none, whatever the runs beside it read.
    if (!place.orgId) return { ...valuesFor(lacking, place, new Map()), ...callers };
    const open = (name: string): boolean => !Object.hasOwn({ ...tree.data.vars, ...callers }, name);
    let now: PlacedValues = new Map();
    if (allVars || lacking.some(({ name }) => open(name))) {
      now = await this.readValues(place);
      const read = allVars ? [...now.keys()] : lacking.map(({ name }) => name);
      const found = valuesSet(new Map(read.filter(open).map((name) => [name, now.get(name) ?? null])));
      // Asked once even with nothing found: what was settled before a restart may be set no more.
      if (!tree.data.vars || Object.keys(found).length > 0) {
        const settled = await this.recorder?.settleVariables(tree.root, found);
        // What is settled stays, here too, where the tree's root has no row to keep it on.
        tree.data.vars = { ...found, ...settled, ...tree.data.vars };
      }
    }
    const held = new Map([...now, ...Object.entries(tree.data.vars ?? {})]);
    return { ...valuesGiven({ vars: lacking, allVars }, place, held), ...callers };
  }

  // Starts a run its admission recorded, or, `recorded` false, one whose id already held a run.
  private async startAdmitted(
    { opts, admission, held, refusal }: PreparedAdmission,
    recorded: boolean,
  ): Promise<AdmittedRun> {
    const { scopedRunId: scoped, runId, plan } = admission;
    const limits = admission.limits?.run;
    if (await this.cancelled(scoped)) {
      held?.release();
      return { runId, outcome: () => this.settle(Promise.reject(new RunCancelledError()), scoped, runId) };
    }
    // DBOS can't inject our dry-run http client, so a dry run must take the in-process path.
    if (this.dbosEnabled && !opts.dryRun) {
      const start = async (): Promise<DurableRun> => {
        if (refusal && !(await this.dbos.holdsWorkflow(scoped))) throw refusal;
        return this.dbos.startDurably(plan, {
          externalUserId: opts.externalUserId,
          runId: scoped,
          initialScope: opts.initialScope,
          pins: opts.pins,
          environment: opts.environment,
          environmentId: opts.environmentId,
          orgId: opts.orgId,
          chatChannelKey: opts.chatChannelKey,
          limits,
          takenOver: opts.takenOver,
        });
      };
      const durable = await this.startDurable(
        scoped,
        recorded ? null : admission,
        start,
        startDataFrom(opts),
      );
      return { runId, outcome: (forHandle) => this.settle(durable.result(forHandle), scoped, runId) };
    }
    const running = this.inProcess.get(scoped);
    if (running) return { runId, outcome: () => running.outcome };
    if (!recorded) return { runId, outcome: () => Promise.reject(alreadyRan(runId)) };
    const durable = new PassThroughDurableStep();
    const outcome = this.settle(this.runInProcess(plan, scoped, opts, durable, limits), scoped, runId);
    this.inProcess.set(scoped, { durable, outcome });
    const forget = (): void => {
      this.inProcess.delete(scoped);
      held?.release();
    };
    void outcome.then(forget, forget);
    return { runId, outcome: () => outcome };
  }

  // Asked once, as the run is admitted: what the run carries for its life, and the caps its workspace is held to.
  private async decideLimits(workspace: string | null): Promise<DecidedRunLimits | null> {
    return this.entitlements ? decideRunLimits(this.entitlements, workspace) : null;
  }

  // `unrecorded` when a run already held the id: one that failed before it ever started runs again.
  private async startDurable(
    scoped: string,
    unrecorded: PlanAdmission | null,
    start: () => Promise<DurableRun>,
    data: KeptStart,
  ): Promise<DurableRun> {
    const em = this.dataSource?.manager;
    if (!em) return start();
    if (unrecorded) {
      const run = await this.rearmIfNeverStarted(em, scoped, unrecorded, start);
      if (run === 'ended') throw alreadyRan(unrecorded.runId);
      if (run !== 'rearmed') return run;
    }
    try {
      return await start();
    } catch (err) {
      // A stop before DBOS launched leaves the run as a crash would, for the next boot to re-arm.
      if (!(err instanceof ShuttingDown)) await this.refuseIfNeverStarted(em, scoped, err, data);
      throw err;
    }
  }

  // Under the run's lock, and committed before its start, so the workflow's gate reads the run running; a run held otherwise starts under the lock, which retention takes before it lets DBOS go (row 27).
  private rearmIfNeverStarted(
    em: EntityManager,
    scoped: string,
    { plan, meta, limits }: PlanAdmission,
    start: () => Promise<DurableRun>,
  ): Promise<'rearmed' | 'ended' | DurableRun> {
    return em.transaction(async (tx) => {
      await lockRunRow(tx, scoped);
      const [row] = await rawQuery<{ status: string }>(tx, `SELECT status FROM runtime_runs WHERE id = $1`, [
        scoped,
      ]);
      // Admitted before and deleted since by retention (row 27): never started again.
      if (!row) return 'ended';
      const held = (await this.dbos.workflowStates([scoped])).get(scoped);
      if (held || !['running', 'waiting', 'completed', 'error'].includes(row.status)) {
        return held === 'ended' ? endedResult(await start()) : start();
      }
      // One left running or waiting and refused is an in-process run or another workflow's, which no durable start may run beside.
      return (await rearmUnstarted(tx, scoped, plan, meta, limits?.run)) ? 'rearmed' : 'ended';
    });
  }

  // Run history says the start failed, and a resend of its id takes the run over; a workflow DBOS holds for it is left to run.
  private async refuseIfNeverStarted(
    em: EntityManager,
    scoped: string,
    cause: unknown,
    start: KeptStart,
  ): Promise<void> {
    try {
      await em.transaction(async (tx) => {
        await lockRunRow(tx, scoped);
        if (this.dbosEnabled && (await this.dbos.holdsWorkflow(scoped))) return;
        const why = isValueMissing(cause) ? cause.message : `it could not be started: ${errorMessage(cause)}`;
        await refuseUnstarted(tx, scoped, why, start);
      });
    } catch (err) {
      this.logger.error(`run ${scoped} could not be started, nor recorded as refused: ${errorMessage(err)}`);
    }
  }

  // The run's outcome as its caller is answered; on both rails the run's row decides whether a cancel landed.
  private async settle(running: Promise<RunResult>, scoped: string, runId: string): Promise<RunResult> {
    this.settling.set(scoped, (this.settling.get(scoped) ?? 0) + 1);
    try {
      return await this.settleOnce(running, scoped, runId);
    } finally {
      const left = (this.settling.get(scoped) ?? 1) - 1;
      if (left > 0) this.settling.set(scoped, left);
      else this.settling.delete(scoped);
    }
  }

  private async settleOnce(running: Promise<RunResult>, scoped: string, runId: string): Promise<RunResult> {
    const ended = await running.then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    try {
      const row = await this.endedRow(scoped);
      if (row?.status === 'cancelled') throw new RunCancelledError();
      const stopped = limitEnded(row);
      if ('error' in ended) throw isRunLimitReached(ended.error) ? ended.error : (stopped ?? ended.error);
      if (stopped) throw stopped;
      return { ...ended.result, outputs: withoutVariables(ended.result.outputs), run_id: runId };
    } catch (err) {
      throw await this.failureOf(err, scoped, runId);
    }
  }

  // Read once: the row decides whether a cancel, or a stop for a limit, ended the run.
  private async endedRow(scoped: string): Promise<EndedRow | null> {
    const em = this.dataSource?.manager;
    if (!em || !this.recorder) return null;
    try {
      const [row] = await rawQuery<EndedRow>(
        em,
        `SELECT status, error, limits FROM runtime_runs WHERE id = $1`,
        [scoped],
      );
      return row ?? null;
    } catch (err) {
      // Fail open, as reading whether it was cancelled does: the run's own outcome stands.
      this.logger.warn(`run ${scoped}: reading how it ended failed: ${errorMessage(err)}`);
      return null;
    }
  }

  // A step failing is a RUN outcome, not a server fault: a 422 or 409 carrying the handle, failing node and step log.
  private async failureOf(err: unknown, scoped: string, runId: string): Promise<DomainError> {
    const details = await this.failureDetails(scoped, runId);
    if (err instanceof DomainError) {
      const told: Record<string, unknown> = {
        ...(refusedKeyIn(err) ? { code: 'run_failed' } : {}),
        ...details,
        ...(err.details ?? {}),
      };
      // Its owner alone is told which key it was, and reads the run itself for it.
      delete told.refused_key;
      return new DomainError(err.message, err.status, told);
    }
    // By its recorded code: DBOS hands the run's caller its end as a plain error.
    if (isRunLimitReached(err)) {
      const refusal = (err as { details: Record<string, unknown> }).details;
      return new DomainError(errorMessage(err), 422, { ...details, ...refusal });
    }
    if (isDurableCancellation(err)) {
      return new DomainError(`Run ${runId} was cancelled`, 409, { code: RUN_CANCELLED, ...details });
    }
    return new DomainError(`Run ${runId} failed: ${errorMessage(err)}`, 422, {
      code: 'run_failed',
      ...details,
    });
  }

  private cancelled(scoped: string): Promise<boolean> {
    return this.recorder?.isCancelled(scoped) ?? Promise.resolve(false);
  }

  // Runs a plan on this process, traced when tracing is on.
  private followed(
    id: string,
    workflowId: string | null | undefined,
    durable: PassThroughDurableStep,
  ): (plan: DagPlan, opts: RunOptions) => Promise<RunResult> {
    return runBegins(
      {
        id,
        facts: () => Promise.resolve({ workflowId: workflowId ?? null }),
        isCancellation: (err) => durable.isCancellation(err),
      },
      (plan: DagPlan, opts: RunOptions) => this.interpreter.run(plan, opts),
    );
  }

  // The run's step substrate is held so POST /runs/:id/events can resume a waitForEvent pause.
  private async runInProcess(
    plan: DagPlan,
    scoped: string,
    opts: RunDispatchOptions,
    durable: PassThroughDurableStep,
    limits: RunLimits | undefined,
  ): Promise<RunResult> {
    const refusal = planRefusal(plan);
    if (refusal) {
      const em = this.dataSource?.manager;
      if (em) await this.refuseIfNeverStarted(em, scoped, refusal, startDataFrom(opts));
      throw refusal;
    }
    this.waiters.set(scoped, durable);
    try {
      return await this.followed(
        scoped,
        opts.workflowId,
        durable,
      )(plan, {
        limits,
        externalUserId: opts.externalUserId,
        runId: scoped,
        durable,
        recorder: this.recorder,
        initialScope: opts.initialScope,
        pins: opts.pins,
        environment: opts.environment,
        environmentId: opts.environmentId,
        orgId: opts.orgId,
        dryRun: opts.dryRun,
        chatChannelKey: opts.chatChannelKey,
      });
    } finally {
      this.waiters.delete(scoped);
    }
  }

  /** Refuses admissions from now on, waits for those under way, then, until the shutdown deadline, for every in-process run to end or park; it never cancels one. */
  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.admitting.size > 0) {
      this.logger.log(`Shutting down: waiting for ${this.admitting.size} run admission(s) under way`);
      // Unbounded: an admission waits on no run, and a stop's kill turns a longer one into the crash it survives.
      await Promise.allSettled(this.admitting);
    }
    const going = (): string[] =>
      [...this.inProcess].filter(([, run]) => !run.durable.parked()).map(([scoped]) => scoped);
    if (going().length === 0) return;
    const ms = this.deadline.remainingMs();
    this.logger.log(
      `Shutting down: waiting up to ${ms} ms for ${going().length} in-process run(s) to end or park`,
    );
    const until = Date.now() + ms;
    while (going().length > 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, SHUTDOWN_POLL_MS));
    }
    const left = going();
    if (left.length > 0) {
      this.logger.warn(
        `Shutting down: stopped waiting for in-process run(s) still going ${SHUTDOWN_WAIT_MS} ms into the stop: ${left.join(', ')}`,
      );
    }
  }

  /** Read the failed run's step log for its own error payload; payloads are withheld to keep the body bounded. */
  private async failureDetails(scoped: string, runId: string): Promise<RunFailureDetails> {
    const em = this.dataSource?.manager;
    if (!em) return { run_id: runId, failed_node_id: null, steps: [] };
    try {
      const rows = await stepRows(em, scoped, false);
      const [run] = await rawQuery<{ step_names: unknown }>(
        em,
        `SELECT plan -> 'step_names' AS step_names FROM runtime_runs WHERE id = $1`,
        [scoped],
      );
      const deciders = await decidersOf(em, rows);
      const steps = rows.map((s) => stepLog(s, stepNameIn(run?.step_names, s.nodeId), false, deciders));
      return { run_id: runId, failed_node_id: failedNodeIdOf(steps), steps };
    } catch (err) {
      // A history read must never replace the run's own failure with a server fault.
      this.logger.warn(`Run ${runId}: reading the step log for its failure failed: ${errorMessage(err)}`);
      return { run_id: runId, failed_node_id: null, steps: [] };
    }
  }

  /** Bind the sub-workflow runner onto the ONE interpreter — a setter, since the runner sits above us and a constructor dep would cycle. */
  bindSubWorkflowRunner(runner: SubWorkflowRunner): void {
    this.interpreter.setSubWorkflowRunner(runner);
  }

  /** Bind the sub-workflow tool CONTRACT source onto the same interpreter. */
  bindWorkflowToolCatalog(catalog: AgentWorkflowCatalog): void {
    this.interpreter.setAgentWorkflowCatalog(catalog);
  }

  /**
   * Run a COMPILED sub-workflow NESTED inside the caller's durable run: one parent
   * checkpoint, so inner steps get no per-step memoization — a mid-run crash re-runs the whole sub-workflow.
   */
  async runSubWorkflowNested(
    plan: DagPlan,
    opts: {
      externalUserId: string;
      /** Deterministic child run id — stable across a crash-replay, so step idempotency keys repeat. */
      runId: string;
      /** The CHILD's workflow and version: the run is recorded under what actually executed. */
      workflowId: string;
      workflowVersionId: string;
      parentRunId: string;
      parentStepKey: string;
      initialScope?: Record<string, unknown>;
      environment?: string | null;
      environmentId?: string | null;
      orgId?: string | null;
      dryRun: DryRun;
      subWorkflowDepth: number;
      subWorkflowBudget: { remaining: number };
      ownErrorLanePaths: boolean;
      skippedStepsFirst: boolean;
      budgetCharged: boolean;
      subWorkflowRoot: string;
      /** The runs between the root and the caller, the caller last. */
      lineage: readonly string[];
      /** The caller's per-run limits; null when it has none. */
      limits: RunLimits | null;
      /** The run tree's budget, which the child's steps are charged to. */
      meter: RunMeter | null;
      /** What the run tree's called runs hold together, which the child adds to. */
      calledRunsData: CalledRunsData;
      /** The variables the caller holds, and the workspace of the CHILD's workflow, which has the ones it lacks. */
      variables: { callers: Record<string, VariableValue>; orgId: string | null };
    },
  ): Promise<{ result: RunResult; given: Answer | null }> {
    const scoped = this.scopedRunId(opts.externalUserId, opts.runId);
    const { callers, orgId } = opts.variables;
    const variables = await this.calledRunVariables(plan, callers, placeOf({ ...opts, orgId }), {
      root: opts.subWorkflowRoot,
      data: opts.calledRunsData,
    });
    // A called run runs again whole after its caller's step is cut off: its earlier attempt's charges go first.
    if (opts.budgetCharged) await this.recorder?.forgetSubWorkflowCharges(opts.subWorkflowRoot, scoped);
    const calledAgain = await this.recorder?.begunEarlier(scoped);
    if (calledAgain) await this.recorder?.forgetAnswer(scoped);
    await this.recorder?.runStarted(scoped, opts.runId, opts.externalUserId, plan, {
      workflowId: opts.workflowId,
      workflowVersionId: opts.workflowVersionId,
      source: 'sub_workflow',
      environment: opts.environment ?? null,
      environmentId: opts.environmentId ?? null,
      dryRun: Boolean(opts.dryRun),
      parentRunId: opts.parentRunId,
      parentStepKey: opts.parentStepKey,
      orgId: opts.orgId ?? null,
      vars: variablesRead(plan, variables),
    });
    const caller = this.waiters.get(opts.parentRunId);
    const run = async (durable: PassThroughDurableStep): Promise<RunResult> => {
      this.waiters.set(scoped, durable);
      try {
        if (!caller && (await this.treeEnded(opts.subWorkflowRoot))) durable.cancel();
        return await this.followed(
          scoped,
          opts.workflowId,
          durable,
        )(plan, {
          externalUserId: opts.externalUserId,
          runId: scoped,
          // The child's steps land in ITS run, so a failure inside is readable instead of showing
          // only as whatever the call returned to the caller.
          recorder: this.recorder,
          durable,
          initialScope: takesVariables(plan)
            ? withVariables(opts.initialScope, variables)
            : opts.initialScope,
          environment: opts.environment,
          environmentId: opts.environmentId,
          orgId: opts.orgId,
          dryRun: opts.dryRun,
          subWorkflowDepth: opts.subWorkflowDepth,
          subWorkflowBudget: opts.subWorkflowBudget,
          ownErrorLanePaths: opts.ownErrorLanePaths,
          skippedStepsFirst: opts.skippedStepsFirst,
          budgetCharged: opts.budgetCharged,
          subWorkflowRoot: opts.subWorkflowRoot,
          subWorkflowLineage: [...opts.lineage, scoped],
          calledWorkflowId: opts.workflowId,
          limits: opts.limits,
          ...(opts.meter ? { meter: opts.meter } : {}),
          calledRunsData: opts.calledRunsData,
          calledAgain,
        });
      } finally {
        this.waiters.delete(scoped);
      }
    };
    let given: Answer | null = null;
    const stop = this.interpreter.answers.listen(scoped, (answer) => (given = answer));
    try {
      // Part of its caller's step: an in-process caller's cancel reaches it here, and a durable caller's as `endRun` ends it.
      const result = await (caller ? caller.nest(run) : callInStep(run));
      return { result, given };
    } finally {
      stop();
    }
  }

  // Read under the root's lock once the called run is registered: an end that commits first is seen here, and one after it reaches the run as `endRun` ends the tree.
  private async treeEnded(root: string): Promise<boolean> {
    const em = this.dataSource?.manager;
    if (!em) return false;
    try {
      const [row] = await withRunLock(em, root, (tx) =>
        rawQuery<{ status: string }>(tx, `SELECT status FROM runtime_runs WHERE id = $1`, [root]),
      );
      return row !== undefined && isTerminal(row.status);
    } catch (err) {
      // Fail open, as reading whether a run was cancelled does: the called run goes on.
      this.logger.warn(`run ${root}: reading whether it ended failed: ${errorMessage(err)}`);
      return false;
    }
  }

  /** Compile a WorkflowIR (from generation) to a RunPlan and run it (sync). */
  async runFromIr(ir: WorkflowIR, opts: IrRunOptions): Promise<RunResult> {
    return (await this.startIr(ir, opts)).outcome();
  }

  /** Run a WorkflowIR with a BOUNDED wait: its result when it settles inside `awaitMs`, else a handle, at once if the service starts to stop; the run goes on. */
  async runFromIrBounded(ir: WorkflowIR, opts: IrRunOptions & { awaitMs: number }): Promise<RunOutcome> {
    const { runId, outcome } = await this.startIr(ir, opts);
    return this.settleWithin(outcome(true), runId, opts.awaitMs);
  }

  /** Guard, compile and admit a WorkflowIR; the caller decides how long to wait on the run. */
  async startIr(ir: WorkflowIR, opts: IrRunOptions): Promise<AdmittedRun> {
    const { plan, dispatch } = await this.compileIr(ir, opts);
    return this.admit(plan, dispatch);
  }

  /** {@link startIr} for a caller who waits for the run's answer only: what the run does after it is its own affair. */
  async startAnswering(ir: WorkflowIR, opts: IrRunOptions): Promise<AnsweringRun> {
    const { plan, dispatch, runId } = await this.compileIr(ir, opts);
    let stop = (): void => undefined;
    // Listening from before the run starts, which may answer before its start is over.
    const given = new Promise<RunAnswer>((resolve) => {
      const scoped = this.scopedRunId(dispatch.externalUserId, runId);
      stop = this.interpreter.answers.listen(scoped, (answer) =>
        resolve({ run_id: runId, answer: answer.value, ended: false }),
      );
    });
    let run: AdmittedRun;
    try {
      run = await this.admit(plan, dispatch);
    } catch (err) {
      stop();
      throw err;
    }
    const atItsEnd = async (forHandle?: boolean): Promise<RunAnswer> => {
      const result = await run.outcome(forHandle);
      return { run_id: runId, answer: extractChatReply(ir, result, null), ended: true };
    };
    return { runId, answer: (forHandle) => Promise.race([given, atItsEnd(forHandle)]).finally(stop) };
  }

  /** The answer of a WorkflowIR's run with a BOUNDED wait, as {@link runFromIrBounded} waits for its result. */
  async answerFromIrBounded(
    ir: WorkflowIR,
    opts: IrRunOptions & { awaitMs: number },
  ): Promise<RunAnswer | RunHandle> {
    const { runId, answer } = await this.startAnswering(ir, opts);
    return this.settleWithin(answer(true), runId, opts.awaitMs);
  }

  /** {@link startIr} for WorkflowIRs that start together or not at all; each entry is its run, or why it could not compile or start, and the rest still run. */
  async startIrTogether(
    entries: ReadonlyArray<{ ir: WorkflowIR; opts: IrRunOptions }>,
  ): Promise<Array<{ run: AdmittedRun } | { error: unknown }>> {
    const compiled = await Promise.allSettled(entries.map(({ ir, opts }) => this.compileIr(ir, opts)));
    const ready = compiled.flatMap((entry) =>
      entry.status === 'fulfilled' ? [{ plan: entry.value.plan, opts: entry.value.dispatch }] : [],
    );
    const started = (await this.admitTogether(ready)).values();
    return compiled.map((entry) => {
      if (entry.status === 'rejected') return { error: entry.reason as unknown };
      const run = started.next().value!;
      return run.status === 'fulfilled' ? { run: run.value } : { error: run.reason as unknown };
    });
  }

  private async compileIr(
    ir: WorkflowIR,
    opts: IrRunOptions,
  ): Promise<{ plan: DagPlan; dispatch: RunDispatchOptions; runId: string }> {
    if (opts.workflowId) await this.runnableWorkflow(opts.workflowId, opts.activeOrgId ?? null);
    const runId = opts.runId ?? randomUUID();
    const plan = await this.compile({ ir }, opts, runId);
    assertPinnedWhole(ir, opts.pins ?? {});
    return { plan, runId, dispatch: { ...opts, runId, orgId: opts.orgId ?? opts.activeOrgId ?? null } };
  }

  private async assertAuthored(source: PlanSource, opts: IrRunOptions): Promise<void> {
    if (!this.catalog) throw new Error('no catalog to check the document against');
    let problem: string | null | undefined;
    if ('ir' in source) {
      await this.assertRunnable(source.ir, opts);
      const ir = source.ir as unknown as Record<string, unknown>;
      const at = opts.workflowId
        ? { workflowId: opts.workflowId }
        : { userId: opts.externalUserId, orgId: opts.activeOrgId ?? opts.orgId ?? null };
      problem = validateAuthoredIr(ir, await this.catalog.authoringFacts(ir, at)).errors[0]?.message;
    } else {
      const ids = runPlanIds(source.plan.nodes);
      problem = sizeProblem({ nodes: ids })?.message ?? ids.map(nodeIdProblem).find(Boolean);
    }
    if (problem) throw new Error(problem);
  }

  /** What holds for every document a caller sends to run, before it is compiled: its steps have ids, and it is within the maximum size of a save or is what one of the workflow's branches already holds. */
  private async assertRunnable(
    ir: WorkflowIR,
    at: { workflowId?: string | null; activeOrgId?: string | null; orgId?: string | null },
  ): Promise<void> {
    const wrongId = wrongIdIn(ir);
    if (wrongId) throw new Error(wrongId);
    const tooLarge = sizeProblem(ir);
    if (!tooLarge) return;
    const saved = at.workflowId
      ? await this.headsOfSize(ir, at.workflowId, at.activeOrgId ?? at.orgId ?? null)
      : [];
    const same = (head: WorkflowIR): boolean =>
      computeDiff(head, ir).entries.every((entry) => entry.path === POSITION_PATH);
    if (!saved.some(same)) throw new Error(tooLarge.message);
  }

  private async headsOfSize(ir: WorkflowIR, workflowId: string, orgId: string | null): Promise<WorkflowIR[]> {
    const em = this.dataSource?.manager;
    if (!em || !isIdShape(workflowId) || !Array.isArray(ir.nodes) || !Array.isArray(ir.edges)) return [];
    const rows = await rawQuery<{ doc: WorkflowIR }>(
      em,
      `SELECT v.doc FROM (
         SELECT DISTINCT ON (v.id) COALESCE(v.workflow_ir, v.workflow_json) AS doc
           FROM workflows w
           JOIN workflow_branches b ON b.workflow_id = w.id
           JOIN workflow_versions v ON v.id = b.head_version_id
          WHERE w.id = $1 AND w.org_id IS NOT DISTINCT FROM $2::uuid
       ) v
       WHERE CASE WHEN json_typeof(v.doc->'nodes') = 'array' AND json_typeof(v.doc->'edges') = 'array'
                  THEN json_array_length(v.doc->'nodes') = $3 AND json_array_length(v.doc->'edges') = $4
                  ELSE false END`,
      [workflowId, orgId, ir.nodes.length, ir.edges.length],
    );
    return rows.map((row) => row.doc);
  }

  /** Compile what a run start was given; one that can't compile is answered 400 before any step runs, and recorded as refused unless its id already holds a run. */
  private async compile(source: PlanSource, opts: IrRunOptions, runId: string): Promise<DagPlan> {
    try {
      if (opts.authored) await this.assertAuthored(source, opts);
      // The workflow id arms the compiler's direct-self-reference guard on `orchestr:call_workflow`.
      return 'ir' in source
        ? this.compiler.compile(source.ir, opts.workflowId ?? undefined)
        : this.compiler.fromRunPlan(source.plan);
    } catch (err) {
      const message = `${REFUSED_RUN_ERROR_PREFIX}${errorMessage(err)}`;
      // Carry the SAME provenance the happy path records — a compile-failed run must still link to its review / env.
      await this.recorder?.runRefused(
        this.scopedRunId(opts.externalUserId, runId),
        runId,
        opts.externalUserId,
        message,
        provenanceOf(opts),
        true,
        startDataFrom(opts),
      );
      throw new DomainError(message, 400, {
        code: 'compile_failed',
        run_id: runId,
        failed_node_id: null,
        steps: [],
      });
    }
  }

  // Past `awaitMs`, or once the service starts to stop, the caller takes a handle; the run's outcome lands on its row, which a poll reads.
  private async settleWithin<T extends object>(
    pending: Promise<T>,
    runId: string,
    awaitMs: number,
  ): Promise<T | RunHandle> {
    const stopping = this.deadline.signal;
    let handBack!: () => void;
    const handedBack = new Promise<null>((resolve) => (handBack = () => resolve(null)));
    const timer = setTimeout(handBack, awaitMs);
    stopping.addEventListener('abort', handBack);
    if (stopping.aborted) handBack();
    try {
      const settled = await Promise.race([pending.then((result) => ({ result })), handedBack]);
      if (settled) return settled.result;
    } finally {
      clearTimeout(timer);
      stopping.removeEventListener('abort', handBack);
    }
    pending.catch((err: unknown) => {
      this.logger.warn(`Run ${runId} failed after its bounded wait elapsed: ${errorMessage(err)}`);
    });
    return { run_id: runId, status: 'running' };
  }

  /** Test ONE step in isolation: compile the single node, seed the caller's upstream samples, run it. Transient — never recorded in run history. */
  async testStep(
    node: { id: string; node_type: string; name?: string; parameters?: Record<string, unknown> },
    sampleScope: Record<string, unknown>,
    opts: TestedBy,
  ): Promise<RunResult> {
    const ir = {
      version: '1',
      name: 'test-step',
      nodes: [
        {
          id: node.id,
          name: node.name ?? node.id,
          node_type: node.node_type,
          type_version: 1,
          parameters: node.parameters ?? {},
          position: { x: 0, y: 0 },
          credentials: null,
          metadata: {},
        },
      ],
      edges: [],
      settings: {},
      metadata: { engine: 'orchestr' },
    } as unknown as WorkflowIR;

    let plan: DagPlan;
    try {
      await this.assertRunnable(ir, {});
      plan = this.compiler.compile(ir);
    } catch (err) {
      throw new DomainError(`Step can't run: ${errorMessage(err)}`, 400);
    }
    if (plan.nodes.some(({ kind }) => kind === 'delay' || kind === 'waitForEvent')) {
      throw new DomainError(
        `"${nameSaid(node.name || node.id)}" only waits, so there is nothing to test on its own. Run the workflow instead.`,
        400,
      );
    }

    try {
      const initialScope = await this.testScope(sampleScope, plan, opts.activeOrgId);
      return await this.runTest(plan, opts, { initialScope });
    } catch (err) {
      if (err instanceof DomainError) throw err;
      throw new DomainError(`Test step failed: ${errorMessage(err)}`, 422);
    }
  }

  /**
   * Test ONE agent node with its real tools: compile the FULL document (tool edges are peeled at
   * compile, invariant #14) and lift the agent's own step into a one-step plan. Transient — never recorded.
   */
  async testAgent(
    ir: WorkflowIR,
    nodeId: string,
    opts: TestedBy & {
      /** The workflow the document is of, which a document over the maximum size must be saved in. */
      workflowId?: string | null;
      input?: string;
      sampleScope?: Record<string, unknown>;
      chatChannelKey?: string | null;
    },
  ): Promise<RunResult> {
    let plan: DagPlan;
    try {
      await this.assertRunnable(ir, opts);
      plan = this.compiler.compileForOneStep(ir);
    } catch (err) {
      this.closeAgentChannel(opts.chatChannelKey);
      throw new DomainError(`Workflow can't compile: ${errorMessage(err)}`, 400);
    }
    const step = findAgentNode(plan, nodeId);
    if (!step) {
      this.closeAgentChannel(opts.chatChannelKey);
      throw new DomainError(`"${nodeId}" isn't an AI Agent node in this workflow`, 400);
    }
    const input = opts.input?.trim();
    // An isolated test runs unconditionally and must never fire the workflow's real error lane;
    // the input override rides as a literal so a typed "{{…}}" task reaches the model instead of throwing.
    const bare: DagAgentNode = { ...step, guards: [] };
    delete bare.onErrorBranch;
    const agent: DagAgentNode = {
      ...bare,
      ...(input ? { input, inputLiteral: true } : {}),
    };
    const sample = { ...(opts.sampleScope ?? {}) };
    delete sample[nodeId]; // a prior run's own-output sample must not collide with the plan node
    try {
      const vars = varsUsedByAgent(ir, nodeId).filter(({ node_id }) => node_id !== nodeId || !input);
      const initialScope = await this.testScope(sample, { vars }, opts.activeOrgId);
      return await this.runTest({ id: `${plan.id}:agent-test`, nodes: [agent] }, opts, {
        initialScope,
        chatChannelKey: opts.chatChannelKey ?? null,
      });
    } catch (err) {
      if (err instanceof DomainError) throw err;
      throw new DomainError(`Agent test failed: ${errorMessage(err)}`, 422);
    } finally {
      this.closeAgentChannel(opts.chatChannelKey);
    }
  }

  // No recorder: a test is transient and never written to run history. Its place is held until it ends, its caller gone or not.
  private async runTest(
    plan: DagPlan,
    opts: TestedBy,
    test: { initialScope: Record<string, unknown>; chatChannelKey?: string | null },
  ): Promise<RunResult> {
    const limits = await this.decideLimits(opts.activeOrgId ?? null);
    const tested = this.tests.run(
      opts.activeOrgId ?? opts.externalUserId,
      maxRunningTests(limits?.workspace),
      () =>
        this.interpreter.run(plan, {
          externalUserId: opts.externalUserId,
          runId: this.scopedRunId(opts.externalUserId, randomUUID()),
          durable: new PassThroughDurableStep(),
          orgId: opts.activeOrgId ?? null,
          limits: limits?.run,
          ...test,
        }),
    );
    return tested.catch(async (err: unknown) => {
      throw await this.withKeyTold(err, opts.signedIn ?? null);
    });
  }

  // A test is recorded nowhere, so its refusal itself tells the key's owner which one it was.
  private async withKeyTold(err: unknown, viewer: string | null): Promise<unknown> {
    const mark = refusedKeyIn(err);
    if (!(err instanceof DomainError) || mark === null) return err;
    const em = this.dataSource?.manager;
    const [told = null] = em ? await refusedKeysToldTo(em, viewer, [mark]) : [];
    return new DomainError(err.message, err.status, { ...err.details, refused_key: told });
  }

  /** End a test-agent step stream so its subscribers' SSE close with the run (never leaks). */
  private closeAgentChannel(channelKey: string | null | undefined): void {
    if (channelKey) this.agentStepBus?.close(channelKey);
  }

  /**
   * Start a run without waiting (long-running / human-in-the-loop). Requires DBOS — an unattended
   * run has to survive a restart. A plan or a WorkflowIR takes the SAME compile seam as the sync routes.
   */
  async startRun(source: PlanSource, opts: IrRunOptions): Promise<{ runId: string }> {
    this.requireDbos();
    const runId = opts.runId ?? randomUUID();
    if (opts.workflowId) await this.runnableWorkflow(opts.workflowId, opts.activeOrgId ?? null);
    const dag = await this.compile(source, opts, runId);
    await this.admit(dag, { ...opts, runId, orgId: opts.orgId ?? opts.activeOrgId ?? null });
    return { runId };
  }

  /** A run's status + step log from the history tables, read as one snapshot; a still-`running` durable run is overlaid with live DBOS status. */
  getRun(runId: string, access: RunAccess, opts: GetRunOptions = {}): Promise<RunDetail> {
    // One snapshot: a wait committed between reading the run and reading its steps would show it waiting on nothing.
    return this.dataSource
      ? this.dataSource.manager.transaction('REPEATABLE READ', (em) => {
          return this.readRun(em, runId, access, opts);
        })
      : this.readRun(undefined, runId, access, opts);
  }

  private async readRun(
    em: EntityManager | undefined,
    runId: string,
    access: RunAccess,
    opts: GetRunOptions,
  ): Promise<RunDetail> {
    const withOutputs = opts.includeStepOutputs !== false;
    // What a team key is told a run answered is read out of its outputs, asked for or not.
    const loadsOutputs = withOutputs || access.teamKey !== null;
    const { row, recorded } = em
      ? await this.resolveActionableRun(em, runId, access, loadsOutputs ? {} : { without: 'outputs' })
      : { row: null, recorded: false };
    // Key downstream lookups off the run's REAL (owner-scoped) id so an org-wide approver reads the same run.
    const scoped = row?.id ?? this.scopedRunId(access.userId, runId);
    const liveStatus = async (): Promise<RunStatus> => {
      const { outputs, ...live } = await this.dbos.getRunStatus(scoped);
      return loadsOutputs ? { ...live, outputs } : live;
    };

    if (!row) {
      // No record: a durable run can still answer from DBOS. A record that was refused must not.
      const live =
        this.dbosEnabled && !recorded && !access.teamKey
          ? await liveStatus()
          : ({ status: 'not_found' } as const);
      return {
        ...live,
        runId,
        workflow_id: null,
        workflow_name: null,
        workflow_version_id: null,
        environment: null,
        environment_id: null,
        variables: null,
        source: null,
        dry_run: false,
        duration_ms: null,
        decided_by: null,
        decided_at: null,
        unattributed_decision: null,
        waiting: null,
        called_by: null,
        calls: [],
        again_of: null,
        run_again: null,
      };
    }

    let status: RunStatus = {
      runId,
      status: row.status,
      outputs: row.outputs ?? undefined,
      error: row.error ?? undefined,
    };
    if (row.status === 'running' && this.dbosEnabled) {
      const live = await liveStatus();
      if (live.status !== 'not_found') status = { ...live, runId };
    }
    // An earlier release saves them with the outputs of a run it ends.
    if (status.outputs) status.outputs = withoutVariables(status.outputs);

    const workflow =
      row.workflowId && em ? await em.findOne(WorkflowEntity, { where: { id: row.workflowId } }) : null;
    const stepNames = row.plan?.step_names;
    const shown = !access.teamKey || seesSteps(access.teamKey, row);
    const steps = em ? await stepRows(em, scoped, shown && (withOutputs || row.dryRun)) : [];
    const deciders = em ? await decidersOf(em, steps, row.decidedBy) : new Map<string, Decider>();
    const marks = steps.map((s) => storedRefusedKey(s.refusedKey));
    const refused = em ? await refusedKeysToldTo(em, access.signedIn ?? null, marks) : [];
    const unattributed = unattributedDecisionOf(row, steps);
    const facts = {
      started_at: row.startedAt?.toISOString() ?? null,
      finished_at: row.finishedAt?.toISOString() ?? null,
      workflow_id: row.workflowId,
      workflow_name: workflow?.name ?? null,
      workflow_version_id: row.workflowVersionId,
      environment: row.environment,
      environment_id: row.environmentId,
      source: row.source,
      dry_run: row.dryRun,
      duration_ms: durationMs(row.startedAt, row.finishedAt),
    };
    const waiting = runWaitingOf(row.status, steps, deciders);
    if (em && access.teamKey && !shown) {
      const { told, error } = await toldInstead(em, access.teamKey, row, status);
      return {
        runId,
        status: status.status,
        error,
        steps: [],
        ...facts,
        decided_by: null,
        decided_at: null,
        unattributed_decision: null,
        waiting: waiting && { kind: waiting.kind, until: null },
        called_by: null,
        calls: [],
        again_of: null,
        run_again: null,
        told,
      };
    }
    return {
      ...status,
      outputs: withOutputs ? status.outputs : undefined,
      ...decisionView(runDecisionOf(steps, unattributed), deciders),
      unattributed_decision: unattributed ? decisionView(unattributed, deciders) : null,
      waiting,
      steps: steps.map((s, i) => ({
        ...stepLog(s, stepNameIn(stepNames, s.nodeId), withOutputs, deciders),
        withheld: row.dryRun ? recordedMarkerOf(s.output) : null,
        refused_key: refused[i] ?? null,
        fix: marks[i] ? 'key' : null,
      })),
      loop_names: loopNames(
        steps.map((s) => s.stepKey),
        stepNames,
      ),
      loops_ended: loopsEnded(
        steps.map((s) => s.stepKey),
        planInRow(row),
        status.status === 'completed',
      ),
      ...(em ? await this.subWorkflowLinks(em, row, scoped, access) : { called_by: null, calls: [] }),
      ...(em ? await this.againLinks(em, row, access) : { again_of: null, run_again: null }),
      ...facts,
      variables: row.vars,
    };
  }

  /** What one step of a run returned; null when the caller can't read the run, or it holds no such step. */
  async stepOutput(runId: string, stepKey: string, access: RunAccess): Promise<StepOutput | null> {
    const em = this.dataSource?.manager;
    if (!em) return null;
    const row = await this.runShowingSteps(em, runId, access);
    if (!row) return null;
    const step = await em.findOne(RuntimeRunStepEntity, { where: { runId: row.id, stepKey } });
    return step ? { step_key: step.stepKey, ...outputOf(step.output) } : null;
  }

  /** The rounds of a loop of a run; null when the caller can't read the run, or it holds no such loop. */
  async loopRounds(
    runId: string,
    loopKey: string,
    asked: RoundsAsked,
    access: RunAccess,
  ): Promise<LoopRounds | null> {
    const em = this.dataSource?.manager;
    if (!em) return null;
    const row = await this.runShowingSteps(em, runId, access);
    if (!row) return null;
    const run = {
      row,
      startedWith: async () => (this.dbosEnabled ? this.dbos.startedWith(row.id) : null),
      stepReturned: async (key: string) =>
        this.dbosEnabled ? this.dbos.stepReturned(row.id, row.planId, key) : null,
    };
    return loopRounds(em, run, loopKey, asked);
  }

  /** The run, without what it ended with, for a caller who may see what its steps returned; null when they can't read it. */
  private async runShowingSteps(
    em: EntityManager,
    runId: string,
    access: RunAccess,
  ): Promise<RuntimeRunEntity | null> {
    const { row } = await this.resolveActionableRun(em, runId, access, { without: 'outputs' });
    if (row && access.teamKey && !seesSteps(access.teamKey, row)) {
      throw new DomainError(whyLess(access.teamKey, row), 403, { code: 'steps_not_shown' });
    }
    return row;
  }

  /**
   * Both ends of a sub-workflow call: the run that called this one, and the runs it
   * called. Without them a nested failure is only readable if you already know where to look.
   */
  private async subWorkflowLinks(
    em: EntityManager,
    run: { parentRunId: string | null; parentStepKey: string | null; plan: Record<string, unknown> | null },
    scoped: string,
    access: RunAccess,
  ): Promise<{ called_by: SubWorkflowRunLink | null; calls: SubWorkflowRunLink[] }> {
    const linkSql = (stepNames: string): string =>
      `SELECT r.run_id, r.parent_step_key, r.workflow_id, r.status, w.name AS workflow_name, ${stepNames} AS step_names
         FROM runtime_runs r LEFT JOIN workflows w ON w.id = r.workflow_id`;
    const reach = [access.orgIds, access.pinned];
    const [parents, children] = await Promise.all([
      run.parentRunId
        ? rawQuery<SubWorkflowRunRow>(
            em,
            `${linkSql("r.plan -> 'step_names'")} WHERE r.id = $1 AND ${runReachSql(2, 3)}`,
            [run.parentRunId, ...reach],
          )
        : Promise.resolve([]),
      rawQuery<SubWorkflowRunRow>(
        em,
        `${linkSql('NULL')} WHERE r.parent_run_id = $1 AND ${runReachSql(2, 3)} ORDER BY r.started_at`,
        [scoped, ...reach],
      ),
    ]);
    const parentRow = parents[0];
    return {
      // The linking step key is recorded on the CHILD, so looking UP it comes from this run's own
      // row — the parent's would be its own caller's, or null.
      called_by: parentRow ? runLink(parentRow, run.parentStepKey, parentRow.step_names) : null,
      calls: children.map((child) => runLink(child, child.parent_step_key, run.plan?.step_names)),
    };
  }

  // The run it runs again and the one that runs it again, as far as the caller sees them.
  private async againLinks(
    em: EntityManager,
    { id, againOf }: Pick<RuntimeRunEntity, 'id' | 'againOf'>,
    access: RunAccess,
  ): Promise<{ again_of: RunLink | null; run_again: RunLink | null }> {
    const kept = againOf === null ? await keptStartOf(em, id) : null;
    const before = kept && 'again_of' in kept ? kept.again_of : againOf;
    const newer = await runAgainOf(em, id);
    const after = newer && !(await this.neverBegan(newer)) ? newer.id : null;
    const rows = await rawQuery<{ id: string; run_id: string; status: string; started_at: Date | null }>(
      em,
      `SELECT r.id, r.run_id, r.status, r.started_at
         FROM runtime_runs r LEFT JOIN workflows w ON w.id = r.workflow_id
        WHERE r.id IN ($1, $2) AND ${runReachSql(3, 4)}`,
      [before, after, access.orgIds, access.pinned],
    );
    const link = (row: (typeof rows)[number]): RunLink => ({
      run_id: row.run_id,
      status: row.status,
      started_at: row.started_at?.toISOString() ?? null,
    });
    const earlier = rows.find((row) => row.id === before);
    const later = rows.find((row) => row.id === after);
    return {
      again_of:
        before === null ? null : earlier ? link(earlier) : { run_id: null, status: null, started_at: null },
      run_again: later ? link(later) : null,
    };
  }

  /** The run `runRef` names, for one who may act on it; null when there is none, or it isn't theirs to touch. */
  async actionable(runRef: string, access: RunAccess): Promise<RuntimeRunEntity | null> {
    if (!this.dataSource) return null;
    const { row } = await this.resolveActionableRun(this.dataSource.manager, runRef, access, {
      without: 'outputs',
    });
    return row;
  }

  /** The caller's most recent COMPLETED run of a workflow, as the editor's sample data; `skipKeys` leaves out those a key or an agent of theirs started. User-scoped: one member's payloads aren't another's. */
  async latestRunOutputs(
    externalUserId: string,
    workflowId: string,
    { skipKeys = false }: { skipKeys?: boolean } = {},
  ): Promise<RunSample | null> {
    if (!this.dataSource) return null;
    const rows: Array<{ run_id: string; outputs: Record<string, unknown> | null; finished_at: Date | null }> =
      await this.dataSource.query(
        `SELECT run_id, outputs, finished_at
           FROM runtime_runs
          WHERE user_id = $1 AND workflow_id = $2 AND ${sampleSource('runtime_runs')}
            ${skipKeys ? `AND ${notByAKey('runtime_runs')}` : ''}
          ORDER BY ${SAMPLE_ORDER}
          LIMIT 1`,
        [externalUserId, workflowId],
      );
    const row = rows[0];
    if (!row) return null;
    const stored = Object.entries(withoutVariables(row.outputs ?? {}));
    const whole = stored.filter(([, output]) => truncatedValueOf(output) === null);
    return {
      run_id: row.run_id,
      finished_at: row.finished_at?.toISOString() ?? null,
      outputs: Object.fromEntries(whole),
      shortened: stored.filter((entry) => !whole.includes(entry)).map(([id]) => id),
    };
  }

  /** {@link latestRunOutputs} for a caller who must still be able to reach the workflow's runs. */
  async sampleFor(access: RunAccess, workflowId: string): Promise<RunSample | null> {
    if (!this.dataSource) return null;
    const rows: Array<{ org_id: string | null }> = await this.dataSource.query(
      `SELECT org_id FROM workflows WHERE id = $1`,
      [workflowId],
    );
    if (!reachesRun(access, { orgId: rows[0]?.org_id ?? null, hasWorkflow: true })) return null;
    return this.latestRunOutputs(access.userId, workflowId);
  }

  /** The runs the caller sees, newest first; optionally one workflow's, only those they started, or those `run` names by either id. */
  async listRuns(
    access: RunAccess,
    opts: { limit?: number; workflowId?: string; startedByCaller?: boolean; run?: string } = {},
  ): Promise<Array<Record<string, unknown>>> {
    if (!this.dataSource) return [];
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const params = visibleRunParams(access);
    let where = VISIBLE_RUN_SQL;
    if (opts.workflowId) {
      params.push(opts.workflowId);
      where += ` AND r.workflow_id = $${params.length}`;
    }
    if (opts.startedByCaller) where += ` AND ${STARTED_BY_CALLER_SQL}`;
    if (opts.run) {
      params.push(opts.run);
      where += ` AND $${params.length} IN (r.id, r.run_id)`;
    }
    params.push(limit);
    const rows: Array<{
      id: string;
      run_id: string;
      plan_id: string;
      workflow_id: string | null;
      workflow_name: string | null;
      workflow_version_id: string | null;
      version_number: number | null;
      environment: string | null;
      environment_id: string | null;
      status: string;
      error: string | null;
      source: string | null;
      dry_run: boolean;
      started_at: Date | null;
      finished_at: Date | null;
      triggered_by: string;
      triggered_by_email: string | null;
      triggered_by_name: string | null;
      started_by_kind: string | null;
      started_by_id: string | null;
      started_by_name: string | null;
      person_email: string | null;
      person_name: string | null;
    }> = await this.dataSource.query(
      `SELECT r.id, r.run_id, r.plan_id, r.workflow_id, w.name AS workflow_name, r.status, r.error,
              r.started_by_kind, r.started_by_id, r.started_by_name,
              ${shownEmailSql('p')} AS person_email, p.name AS person_name,
              r.source, r.dry_run, r.started_at, r.finished_at, r.environment, r.environment_id,
              r.workflow_version_id, v.version_number,
              r.user_id AS triggered_by, ${shownEmailSql('u')} AS triggered_by_email, u.name AS triggered_by_name
         FROM runtime_runs r
         LEFT JOIN workflows w ON w.id = r.workflow_id
         LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
         LEFT JOIN users u ON u.id = r.user_id
         LEFT JOIN users p ON r.started_by_kind = 'person' AND p.id = r.started_by_id
        WHERE ${where}
        ORDER BY r.started_at DESC
        LIMIT $${params.length}`,
      params,
    );
    const { teamKey } = access;
    const told = teamKey
      ? await toldErrors(
          this.dataSource.manager,
          rows.filter((r) => !seesSteps(teamKey, { dryRun: r.dry_run, startedById: r.started_by_id })),
        )
      : new Map<string, string | null>();
    return rows.map((r) => ({
      id: r.id,
      run_id: r.run_id,
      plan_id: r.plan_id,
      workflow_id: r.workflow_id,
      workflow_name: r.workflow_name,
      workflow_version_id: r.workflow_version_id,
      version_number: r.version_number,
      environment: r.environment,
      environment_id: r.environment_id,
      status: r.status,
      error: told.has(r.id) ? told.get(r.id) : r.error,
      source: r.source,
      dry_run: r.dry_run,
      started_at: r.started_at?.toISOString() ?? null,
      finished_at: r.finished_at?.toISOString() ?? null,
      duration_ms: durationMs(r.started_at, r.finished_at),
      triggered_by: { id: r.triggered_by, email: r.triggered_by_email, name: r.triggered_by_name },
      started_by:
        r.started_by_kind === 'person'
          ? { kind: 'person', id: r.started_by_id, email: r.person_email, name: r.person_name }
          : r.started_by_kind && { kind: r.started_by_kind, name: r.started_by_name },
    }));
  }

  /** One entry per parked wait-for-event (approvals inbox), or per topic for waits sharing one receive; a decided or lapsed wait is left out. */
  async listWaitingRuns(access: RunAccess, workflowId?: string): Promise<Array<Record<string, unknown>>> {
    if (!this.dataSource) return [];
    const params = [...visibleRunParams(access), TIMER_TOPIC_SQL_PREFIX];
    let where = `r.status = 'waiting'
        AND ${parkedStep('s')}
        AND s.waiting_topic NOT LIKE $${params.length} || '%'
        AND ${VISIBLE_RUN_SQL}`;
    if (workflowId) {
      params.push(workflowId);
      where += ` AND r.workflow_id = $${params.length}`;
    }
    const rows: InboxRow[] = await this.dataSource.query(
      `SELECT r.id, r.run_id, r.workflow_id, w.name AS workflow_name, s.step_key, s.node_id, s.waiting_topic,
              left(r.plan -> 'step_names' ->> s.node_id, ${NAME_CHARS_READ}) AS step_name, s.delivery_topic, s.claimed_at, s.waiting_since, s.waiting_timeout_at,
              r.user_id AS triggered_by, ${shownEmailSql('u')} AS triggered_by_email, u.name AS triggered_by_name
         FROM runtime_run_steps s
         JOIN runtime_runs r ON r.id = s.run_id
         LEFT JOIN workflows w ON w.id = r.workflow_id
         LEFT JOIN users u ON u.id = r.user_id
        WHERE ${where}
        ORDER BY s.waiting_since ASC, s.step_key ASC`,
      params,
    );
    return inboxEntries(rows);
  }

  /** Answers one parked wait — the step named, else the oldest undecided one on `topic` more than the margin from timing out — and returns its step key, null for a shared receive. */
  async sendEvent(
    runId: string,
    topic: string,
    payload: unknown,
    access: RunAccess,
    stepKey?: string,
  ): Promise<string | null> {
    const em = this.dataSource?.manager;
    if (!em) {
      // Bare embedding (no history tables): DBOS buffers sends itself, and without the
      // runtime_runs row the caller may only resume their own run.
      if (isTimerWait(topic)) throw timerTopicRefusal(topic);
      this.requireDbos();
      await this.dbos.sendEvent(this.scopedRunId(access.userId, runId), topic, eventMessage(payload));
      return null;
    }
    const { row } = await this.resolveActionableRun(em, runId, access);
    if (!row) throw new DomainError(`Run ${runId} not found`, 404);
    const scoped = row.id;
    // Before it is claimed: a decision once taken is sent until its run has it.
    const notSent = this.held.of(scoped)?.expect(heldBytes(payload)!);
    try {
      return await this.sendTo(em, row, runId, topic, payload, access, stepKey);
    } catch (err) {
      notSent?.();
      throw err;
    }
  }

  private async sendTo(
    em: EntityManager,
    row: RuntimeRunEntity,
    runId: string,
    topic: string,
    payload: unknown,
    access: RunAccess,
    stepKey: string | undefined,
  ): Promise<string | null> {
    const scoped = row.id;
    // A run still waiting whose workflow nothing will resume, as when its recovery gave up, has nothing left to take a decision.
    const stopped = row.status === 'waiting' && this.dbosEnabled && (await this.dbos.wontResume(scoped));
    // Chosen under the run's lock, so two events never pick the same wait; a claim parks nothing, so nothing is re-derived.
    const taken = await withRunLock(em, scoped, async (tx): Promise<WaitTaken> => {
      // Judged on the row the lock holds, so a run another write has just ended is refused for that instead.
      if (stopped && (await tx.findOneByOrFail(RuntimeRunEntity, { id: scoped })).status === 'waiting') {
        const refused = new DomainError(
          `Run ${runId} has stopped, so a decision can no longer reach it — run it again`,
          409,
        );
        return { refused, decided: undefined };
      }
      return this.takeWaits(tx, scoped, runId, topic, stepKey, access, payload);
    });
    if ('refused' in taken) {
      if (taken.decided) await this.resend(scoped, taken.decided);
      throw taken.refused;
    }
    const lead = taken.waits[0]!;
    try {
      await this.deliver(em, runId, scoped, lead, lead.deliveryTopic ?? topic, payload);
    } catch (err) {
      await withRunLock(em, scoped, (tx) => unclaimWaits(tx, scoped, taken.waits, taken.claimedAt));
      throw err;
    }
    return taken.waits.length === 1 ? lead.stepKey : null;
  }

  private async takeWaits(
    tx: EntityManager,
    scoped: string,
    runId: string,
    topic: string,
    stepKey: string | undefined,
    access: RunAccess,
    payload: unknown,
  ): Promise<WaitTaken> {
    const run = await tx.findOneByOrFail(RuntimeRunEntity, { id: scoped });
    const parked = run.status === 'waiting' ? await parkedSteps(tx, scoped) : [];
    const waits = waitFor(parked, topic, stepKey);
    if (!waits) {
      const claimed = parked.find(
        (s) =>
          s.claimedAt !== null &&
          s.waitingTopic === topic &&
          (stepKey === undefined || s.stepKey === stepKey),
      );
      const named =
        stepKey !== undefined && !parked.some((s) => s.stepKey === stepKey)
          ? await tx.findOneBy(RuntimeRunStepEntity, { runId: scoped, stepKey })
          : null;
      return {
        refused: noWaitOn({ runId, topic, stepKey, parked, named }),
        decided: claimed ? receiveMates(parked, claimed)[0] : undefined,
      };
    }
    const claimedAt = await claimWaits(tx, scoped, waits, access.userId, payload);
    return claimedAt
      ? { waits, claimedAt }
      : { refused: lateRefusal(runId, waits, aimedAt(topic, stepKey)), decided: undefined };
  }

  /** Send again every decision claimed on a parked wait that its run has not taken, by the same key; resolves to how many went out. */
  async resendClaims(olderThanSeconds: number): Promise<number> {
    const em = this.dataSource?.manager;
    if (!em || !this.dbosEnabled) return 0;
    const claimed = await em.find(RuntimeRunStepEntity, {
      where: { ...PARKED_STEP, claimedAt: LessThan(new Date(Date.now() - olderThanSeconds * 1000)) },
    });
    let sent = 0;
    for (const lead of claimLeads(claimed)) if (await this.resend(lead.runId, lead)) sent++;
    return sent;
  }

  private async resend(scoped: string, lead: RuntimeRunStepEntity): Promise<boolean> {
    if (!this.dbosEnabled || !lead.waitingTopic || !stillInTime(lead)) return false;
    try {
      await this.dbos.sendEvent(
        scoped,
        lead.deliveryTopic ?? lead.waitingTopic,
        eventMessage(lead.claimedPayload),
        claimKey(scoped, lead),
      );
      return true;
    } catch (err) {
      this.logger.warn(
        `Resending the decision for ${scoped} step ${lead.stepKey} failed: ${errorMessage(err)}`,
      );
      return false;
    }
  }

  private async deliver(
    em: EntityManager,
    runId: string,
    scoped: string,
    lead: RuntimeRunStepEntity,
    topic: string,
    payload: unknown,
  ): Promise<void> {
    const delivered = this.dbosEnabled
      ? await this.dbos
          .sendEvent(scoped, topic, eventMessage(payload), claimKey(scoped, lead))
          .then(() => true, undeliveredIfUnknown)
      : (this.waiters.get(scoped)?.deliver(topic, eventMessage(payload)) ?? false);
    if (delivered) return;
    const run = await em.findOneBy(RuntimeRunEntity, { id: scoped });
    if (run?.status === 'cancelled') throw new DomainError(`Run ${runId} was cancelled`, 409);
    throw new DomainError(
      `Run ${runId} is no longer waiting (the run did not survive a restart; re-run the workflow)`,
      409,
    );
  }

  /**
   * Cancel a run at its next step boundary, on either rail; a step already in flight finishes. A run another
   * run's step started is refused — its caller is what to cancel. Idempotent: a finished run answers its status.
   */
  async cancelRun(
    runId: string,
    access: RunAccess,
    mayEdit: (ranIn: PolicySubject) => Promise<boolean>,
  ): Promise<RunStatus> {
    const em = this.dataSource?.manager;
    if (!em) {
      // Bare embedding (no history tables): only durable runs are addressable.
      this.requireDbos();
      await this.dbos.cancelWorkflow(this.scopedRunId(access.userId, runId));
      return { runId, status: 'cancelled' };
    }
    const { row } = await this.resolveActionableRun(em, runId, access);
    if (!row) throw new DomainError(`Run ${runId} not found`, 404);
    if (!(await mayEdit({ orgId: await this.orgOf(em, row), ownerUserId: row.userId }))) {
      throw new DomainError(
        'You can see this run but not cancel it: only someone who may edit workflows in this workspace can',
        403,
        { code: 'may_not_cancel' },
      );
    }
    if (isTerminal(row.status)) return { runId, status: row.status };
    if (row.parentRunId) {
      throw new DomainError(
        `Run ${runId} was started by another run's step — cancel the run that called it`,
        409,
        {
          code: 'called_run',
        },
      );
    }
    return { runId, status: (await this.endRun(em, row.id, { cancel: true })).status ?? row.status };
  }

  /** Whether a caller here still awaits the run's outcome, which reads its rows and its DBOS record until it has it. */
  isSettlingHere(scoped: string): boolean {
    return this.settling.has(scoped);
  }

  /** The runs at work in this process, those that ended and still have a step under way among them. */
  atWorkHere(): string[] {
    return this.held.ids();
  }

  /** Whether `newer` ended before it did anything, so that the run it was to run again can be run again by another. */
  async neverBegan({ id, idle, unbegun }: NewerRun): Promise<boolean> {
    return idle || (unbegun && !(await this.dbos.holdsWorkflow(id)));
  }

  /** Cancels a top-level run of an erased workspace through the one end a cancel takes; whether it ended it now. */
  async cancelForErasure(scoped: string): Promise<boolean> {
    const em = this.dataSource?.manager;
    if (!em) return false;
    return (await this.endRun(em, scoped, { cancel: true })).ended;
  }

  /** Whether this instance is running a top-level run, or can take it on: in process here, or a durable one DBOS will resume here. */
  async isRunningHere(run: { id: string; dryRun: boolean; parentRunId: string | null }): Promise<boolean> {
    if (this.waiters.has(run.id)) return true;
    if (!this.dbosEnabled || run.dryRun || run.parentRunId) return false;
    return this.dbos.canResume(run.id);
  }

  /** Stop a top-level run still running here past the time it was admitted under, through the one end a cancel takes; whether it stopped. */
  async stopOverTime(scoped: string, maxSeconds: number): Promise<boolean> {
    const em = this.dataSource?.manager;
    if (!em || !this.recorder) return false;
    const stop = {
      message: activeTimeLimitReached(maxSeconds).message,
      floor: await this.recorder.inFlightFloor(),
    };
    return (await this.endRun(em, scoped, { stop })).ended;
  }

  // The one end of a run, decided under its lock (a stop only while still past its time): DBOS, then its row, then once committed its tree here.
  private async endRun(
    em: EntityManager,
    scoped: string,
    end: { cancel: true } | { stop: { message: string; floor: Date } },
  ): Promise<{ status: RunStatus['status'] | null; ended: boolean }> {
    const stop = 'stop' in end ? end.stop : null;
    // Under the run's lock, so an event either lands before the end or finds its wait ended — never both.
    const outcome = await em.transaction(async (tx) => {
      await lockRunRow(tx, scoped);
      const fresh = await tx.findOne(RuntimeRunEntity, { where: { id: scoped } });
      if (
        !fresh ||
        isTerminal(fresh.status) ||
        (stop !== null && !(await stillOverTime(tx, scoped, stop.floor)))
      ) {
        return { status: fresh?.status ?? null, ended: false, tree: [] as string[] };
      }
      if (this.dbosEnabled) await this.dbos.cancelWorkflow(scoped);
      if (stop !== null) await recordStop(tx, scoped, stop.message);
      else await recordCancel(tx, scoped);
      const status: RunStatus['status'] = stop !== null ? 'error' : 'cancelled';
      return { status, ended: true, tree: await descendantsInFlight(tx, scoped) };
    });
    // Told once committed, so an in-flight delivery reads the end; a dry run, and a durable run's called runs, are in process.
    if (outcome.ended) for (const id of [scoped, ...outcome.tree]) this.waiters.get(id)?.cancel();
    return { status: outcome.status, ended: outcome.ended };
  }

  /** Linkage guard for a caller-started run of a workflow: it must exist AND live in the caller's active org — anything else is an indistinguishable 404. */
  async runnableWorkflow(workflowId: string, activeOrgId: string | null): Promise<WorkflowEntity> {
    const notFound = new DomainError(`Workflow ${workflowId} not found`, 404);
    if (!isIdShape(workflowId)) throw notFound;
    const em = this.dataSource?.manager;
    if (!em) throw notFound;
    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    if (!wf || wf.orgId !== activeOrgId) throw notFound;
    return wf;
  }

  /** The DBOS workflow id is namespaced per user, so a client-supplied `run_id` can never resolve or collide outside the caller's namespace. */
  private scopedRunId(externalUserId: string, runId: string): string {
    return `${externalUserId}:${runId}`;
  }

  /**
   * Resolve a run the caller may see/act on: their own, else — for an INTERACTIVE session only — any run in
   * their active org (the X-Org-Id guard already proved membership). A bearer credential never reaches another
   * member's run. {@link VISIBLE_RUN_SQL} is the same answer for a list.
   */
  private async resolveActionableRun(
    em: EntityManager,
    runRef: string,
    access: RunAccess,
    opts: { without?: keyof RuntimeRunEntity } = {},
  ): Promise<{ row: RuntimeRunEntity | null; recorded: boolean }> {
    const select = opts.without ? columnsBut(em, RuntimeRunEntity, opts.without) : undefined;
    // Resolve the inbox's UNIQUE row id (`<owner>:<run>`) EXACTLY — the PK allows the same
    // run_id across users, so matching on run_id could pick the wrong run.
    const exact =
      (await em.findOne(RuntimeRunEntity, { select, where: { id: runRef } })) ??
      // Back-compat: a bare run_id, scoped to the caller so it can never resolve another user's run.
      (await em.findOne(RuntimeRunEntity, {
        select,
        where: { id: this.scopedRunId(access.userId, runRef) },
      }));
    if (exact) {
      const orgId = await this.orgOf(em, exact);
      if (!reachesRun(access, { orgId, hasWorkflow: exact.workflowId !== null })) {
        return { row: null, recorded: true };
      }
      if (exact.userId === access.userId) {
        return { row: seesOwnRun(access, exact) ? exact : null, recorded: true };
      }
      if (access.orgWide && access.activeOrgId && exact.workflowId) {
        const inOrg: unknown[] = await em.query(
          `SELECT 1 FROM workflows WHERE id = $1 AND org_id = $2 LIMIT 1`,
          [exact.workflowId, access.activeOrgId],
        );
        if (inOrg.length > 0) return { row: exact, recorded: true };
      }
      return { row: null, recorded: true }; // exists but not the caller's to touch → indistinguishable 404
    }
    return { row: null, recorded: false };
  }

  /** The org a run is of: its own, else its workflow's for one recorded before runs kept it; null when org-less or gone. */
  private async orgOf(
    em: EntityManager,
    { orgId, workflowId }: Pick<RuntimeRunEntity, 'orgId' | 'workflowId'>,
  ): Promise<string | null> {
    if (orgId !== null || workflowId === null) return orgId;
    const rows: Array<{ org_id: string | null }> = await em.query(
      `SELECT org_id FROM workflows WHERE id = $1`,
      [workflowId],
    );
    return rows[0]?.org_id ?? null;
  }

  private requireDbos(): void {
    if (!this.dbosEnabled) {
      throw new DomainError('Asynchronous runs require DBOS (set DBOS_ENABLED=true)', 409);
    }
  }
}

/** The `code` a run's caller is answered with when its run was cancelled. */
export const RUN_CANCELLED = 'run_cancelled';

/** Whether a run entry point's rejection is its run having been cancelled, not failing. */
export function isRunCancelled(err: unknown): boolean {
  return err instanceof DomainError && err.details?.code === RUN_CANCELLED;
}

function durationMs(started: Date | null, finished: Date | null): number | null {
  if (!started || !finished) return null;
  return Math.max(0, finished.getTime() - started.getTime());
}

/** Find the compiled AGENT step for `nodeId` anywhere in the plan, including nested sub-plans (loop body, branch, error lane). */
function findAgentNode(plan: DagPlan, nodeId: string): DagAgentNode | null {
  for (const node of plan.nodes) {
    if (node.kind === 'agent' && node.id === nodeId) return node;
    const nested: DagPlan[] = [];
    if ('body' in node && node.body) nested.push(node.body);
    if ('branches' in node && Array.isArray(node.branches)) nested.push(...node.branches);
    if ('onErrorBranch' in node && node.onErrorBranch) nested.push(node.onErrorBranch);
    for (const sub of nested) {
      const found = findAgentNode(sub, nodeId);
      if (found) return found;
    }
  }
  return null;
}

// Every column of `entity` but one, so a row's payload is never read only to be dropped.
function columnsBut<T extends object>(
  em: EntityManager,
  entity: new () => T,
  without: keyof T,
): FindOptionsSelect<T> {
  const columns = em.connection.getMetadata(entity).columns.map((column) => column.propertyName);
  const wanted = columns.filter((column) => column !== without).map((column) => [column, true]);
  return Object.fromEntries(wanted) as FindOptionsSelect<T>;
}

type StepRow = RuntimeRunStepEntity & { hasOutput: boolean };

/** A run's steps in the order they started, their outputs left in the database unless asked for. */
async function stepRows(em: EntityManager, scopedRunId: string, withOutputs: boolean): Promise<StepRow[]> {
  const steps = await em.find(RuntimeRunStepEntity, {
    ...(withOutputs ? {} : { select: columnsBut(em, RuntimeRunStepEntity, 'output') }),
    where: { runId: scopedRunId },
    order: { startedAt: 'ASC' },
  });
  if (withOutputs)
    return steps.map((s) => ({ ...s, hasOutput: s.output !== null && s.output !== undefined }));
  // Its size tells most outputs from a stored `null` without reading them.
  const returned = await rawQuery<{ step_key: string }>(
    em,
    `SELECT step_key FROM runtime_run_steps
      WHERE run_id = $1 AND output IS NOT NULL
        AND CASE WHEN pg_column_size(output) > 16 THEN true ELSE output::text <> 'null' END`,
    [scopedRunId],
  );
  const keys = new Set(returned.map((row) => row.step_key));
  return steps.map((s) => ({ ...s, hasOutput: keys.has(s.stepKey) }));
}

function outputOf(output: unknown): Omit<StepOutput, 'step_key'> {
  return {
    output: output ?? null,
    output_preview: previewOf(output),
    output_truncated: truncationOf(output),
  };
}

/** One step of the run log; payload fields are WITHHELD, never blanked, when the read asked for no outputs. */
function stepLog(
  s: StepRow,
  name: string | null,
  includeOutputs: boolean,
  deciders: Map<string, Decider>,
): Record<string, unknown> {
  return {
    step_key: s.stepKey,
    node_id: s.nodeId,
    // The name the step had in what this run ran; null for a run recorded before runs kept them.
    name,
    kind: s.kind,
    status: s.status,
    // Replayed (pinned) steps skipped the provider — the panel says "replayed".
    pinned: s.pinned,
    // Errored-but-tolerated (continue-on-fail): 'error' status, run went on.
    continued: s.continued,
    // Its result is the earlier run's, which this run goes on from.
    taken_over: s.takenOver,
    // A cancel stopped it: 'error' status too, though it didn't fail.
    cancelled: s.error === CANCELLED_STEP_ERROR,
    // A restart cut it off: 'error' status and continued, though it didn't fail either.
    cut_off: s.error === CUT_OFF_STEP_ERROR,
    // How many provider calls this step took (retry-on-fail) — 1 unless retried.
    attempts: s.attempts,
    has_output: s.hasOutput,
    ...(includeOutputs ? outputOf(s.output) : {}),
    error: s.error,
    // Non-fatal reference warnings: full-string `{{ref}}`s that resolved to nothing on this step.
    warnings: s.warnings ?? null,
    waiting: stepWaitingOf(s, deciders),
    decided_by: s.decidedBy ? (deciders.get(s.decidedBy) ?? null) : null,
    decided_at: s.decidedAt?.toISOString() ?? null,
    started_at: s.startedAt?.toISOString() ?? null,
    finished_at: s.finishedAt?.toISOString() ?? null,
  };
}

/** The stored step output, serialized and capped (~2KB) for list/detail rendering. */
function previewOf(output: unknown): string | null {
  if (output === null || output === undefined) return null;
  // An oversized value was stored as its head — preview THAT, not the marker wrapping it.
  const stored = truncatedValueOf(output);
  const raw = stored ? stored.preview : JSON.stringify(output);
  return raw.length > OUTPUT_PREVIEW_CHARS ? `${cutText(raw, OUTPUT_PREVIEW_CHARS)}…` : raw;
}

/** Refuses a run that would replay the stored head of a step's answer as the answer itself. */
function assertPinnedWhole(ir: WorkflowIR, pins: Record<string, unknown>): void {
  const step = ir.nodes.find((node) => truncatedValueOf(pins[node.id]) !== null);
  if (!step) return;
  throw new DomainError(
    `The pinned answer of "${step.name || step.id}" was shortened when it was stored. Test the step again, then pin it.`,
    400,
    { code: 'pinned_answer_shortened', node_id: step.id },
  );
}

/** What was cut from an oversized step output, or null when the value was stored whole. */
function truncationOf(output: unknown): { size_chars: number; max_chars: number } | null {
  const stored = truncatedValueOf(output);
  return stored ? { size_chars: stored.size_chars, max_chars: stored.max_chars } : null;
}

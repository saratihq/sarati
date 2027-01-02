import { Logger } from '@nestjs/common';

import { errorMessage } from '../common/error-message';
import { cutText } from '../common/whole-json';
import { refusedKeyIn } from '../connections/refused-key';
import {
  callersRefusal,
  forEachLimitReached,
  RUN_LOOP_ROUNDS,
  RUN_STEPS,
  unfinishedCallRefused,
  whileLimitReached,
  type RunLimits,
} from '../entitlements/run-limits';
import { withheldAccount, withheldDelay, withheldWait } from '../providers/dry-run-marker';
import {
  PassThroughDurableStep,
  RunCancelledError,
  type DurableStep,
  type ParkHooks,
} from '../providers/durable-step';
import type {
  ManagedIntegrationProvider,
  RunActionInput,
  RunActionResult,
} from '../providers/managed-integration-provider';
import { accountRefFields } from './account-ref';
import {
  accountNotFilledNote,
  AgentStepsExhausted,
  referenceWrittenIn,
  sentAsTextNote,
  TOOL_RESULT_LEFT_OUT,
  type AgentMessage,
  type AgentModelAuth,
  type AgentModelPort,
  type AgentProvider,
  type AgentResult,
  type AgentStep,
  type AgentStepSink,
  type AgentToolCatalog,
  type AgentWorkflowCatalog,
  type DagAgentTool,
  type JsonSchema,
  type ModelTurn,
  type ToolSchema,
  type Usage,
} from './agent';
import type { BlobStore } from './blob-store';
import { defaultCodeRunner, type CodeInput, type CodeRunner } from './code-runner';
import { ConditionBudget, isTooLargeToRead, RunConditions } from './condition-budget';
import type { FailureReader } from './failed-reads';
import type { Condition } from './condition';
import { evaluateCondition } from './conditions';
import { holdsAccountsBack, type DryRun } from './dry-run';
import {
  resolveReference,
  resolveReferences,
  type AccountReader,
  type UnresolvedRefSink,
} from './reference-resolver';
import { isScopeStart } from './dag-plan';
import { eventTopicFor } from './event-wait';
import { assertAnswerableTopic, WAKE_POLL_MS } from './timer-wait';
import type { RuntimeStepKind } from '../database/entities/runtime-run.entity';
import { OutputCappedDurableStep } from './output-capped-durable-step';
import {
  type AfterFailedTry,
  type FailedTries,
  headWhenLarge,
  type RunRecorder,
} from './run-recorder.service';
import { heldVariables, itemRound, whileRound, withoutVariables } from './run-names';
import { DurableRunMeter, InMemoryRunMeter, MeteredDurableStep, type RunMeter } from './run-meter';
import { RETRY_WAIT_MAX_MS, type RunResult, type TraceEntry } from './run-plan';
import { isStepInputTooLarge, StepInputBudget } from './step-input-budget';
import { DEFAULT_STEP_OUTPUT_MAX_BYTES } from './step-output-cap';
import { RunAnswers } from './run-answers';
import { StepWarnings } from './step-warnings';
import {
  failedBefore,
  fieldsOf,
  hasAnswer,
  listScope,
  requestKey,
  routeHeld,
  routeTaken,
  stepOver,
  type TakenOp,
  type TakenOver,
  TakenOverDurableStep,
  turnsTaken,
} from './taken-over';
import { HeldData, heldIn } from './held-data';
import {
  beforeSending,
  BegunBeforeDurableStep,
  bothSent,
  havingSent,
  type Sent,
  sentBefore,
} from './what-was-sent';
import { type CalledRunsData, RunDataTotal, startHeldBytes } from './stored-data';
import { isCalledLoopTooLarge, type SubWorkflowCall, type SubWorkflowRunner } from './sub-workflow-runner';
import { stepIs, tracedSteps } from '../tracing/load';

export interface RunOptions {
  /** Our end-user identity — scopes connections/accounts per tenant. */
  externalUserId: string;
  /** Durability substrate each action runs under; defaults to the non-durable pass-through. */
  durable?: DurableStep;
  /** Scoped run id for history recording — both or neither with `recorder`, else recording is off. */
  runId?: string;
  /** Run-history recorder — both or neither with `runId`, else recording is off. */
  recorder?: RunRecorder;
  /** Seed values for the run scope; triggers put the firing event here as `trigger`. */
  initialScope?: Record<string, unknown>;
  /** Execution-time output overrides keyed by node id — a pinned node replays instead
   *  of executing. Ephemeral run input: never enters the doc, IR, diff, merge, or `irContentKey`. */
  pins?: Record<string, unknown>;
  /** Display-name snapshot of the run's env (with `orgId`, the legacy pre-006 resolution key). */
  environment?: string | null;
  /** Env-scoped run → steps resolve their account through the env's slots; unset = personal pool. */
  environmentId?: string | null;
  /** Org scope for legacy pre-006 env resolution. */
  orgId?: string | null;
  /** Dry run (preview): no state-changing external call fires; delays/waits skip. Default false. */
  dryRun?: DryRun;
  /** Scoped `workflow:env:session` channel agent steps stream to; absent → publishes nothing. */
  chatChannelKey?: string | null;
  /** Sub-workflow-as-tool call depth; bounded by {@link MAX_SUB_WORKFLOW_DEPTH}. Absent → 0. */
  subWorkflowDepth?: number;
  /** The legacy engine's in-memory sub-workflow invocation budget, shared by a run tree; absent at a top level → a fresh one. */
  subWorkflowBudget?: { remaining: number };
  /** Waits another wait on their topic can be parked beside receive on their own step's topic; off only for a run from before that existed. Default true. */
  sharedTopicsByStep?: boolean;
  /** Every wait receives on its own step's topic, as a run on the sequenced engine does. */
  everyWaitByStep?: boolean;
  /** Each sub-workflow call an agent makes is charged once, inside its own step, against its run tree's one durable count. */
  budgetCharged?: boolean;
  /** The run a nested run's sub-workflow calls are charged to; absent at a top level, which is its own root. */
  subWorkflowRoot?: string;
  /** The runs between the run tree's root and this one, this one last; empty for the root. */
  subWorkflowLineage?: readonly string[];
  /** The called workflow this run is of; absent at a top level. */
  calledWorkflowId?: string;
  /** Each error lane's steps are keyed under its source, so two copies of one handler never share a key; off only on the legacy engine. Default true. */
  ownErrorLanePaths?: boolean;
  /** Steps no way leads to are settled before any other starts, so whoever reads one finds it empty wherever it stands; off only for a run from before that, which settles each as its turn comes. Default true. */
  skippedStepsFirst?: boolean;
  /** The per-run limits the run was admitted under; absent for a run admitted before limits existed, which runs without them. */
  limits?: RunLimits | null;
  /** The run tree's budget a nested run charges its steps to, its caller's; absent at a top level, which makes its own. */
  meter?: RunMeter;
  /** What the run tree's called runs hold together; absent at a top level, which starts one for those it calls. */
  calledRunsData?: CalledRunsData;
  /** Whether an earlier process began this called run, which then runs again whole inside its caller's step. */
  calledAgain?: boolean;
  /** What it takes over from the run it goes on from. */
  takenOver?: TakenOver;
  /** Set where a finished run's record is only followed: hears what no op records. */
  follower?: RunFollower;
}

/** Hears, of a run whose record is only followed, what no op records. */
export interface RunFollower {
  /** A router left by its output `port`, or a While round went on (0) or was the last (1). */
  routed(key: string, port: number): void;
  /** The loop `key` over items made its list out of `scope`. */
  looped(key: string, scope: Record<string, unknown>): void;
  /** The step is about to send its request under `key`; `fields` says what the request is made of. */
  requests(stepKey: string, key: string, fields: () => string): void;
  /** What the call `callKey` gave the AI Agent `agentKey`, or why it was none. */
  gave(agentKey: string, callKey: string, what: TakenOp): void;
}

/** Threaded through the recursion so nested action ids stay durable-key-unique. */
export interface RunContext {
  durable: DurableStep;
  externalUserId: string;
  environment: string | null;
  environmentId: string | null;
  orgId: string | null;
  planId: string;
  /** Why the run holds data under a step's id before the step has run; null where it is not a name the run fills in. */
  whyTaken: (id: string) => string | null;
  /** What a step may read of one whose failure is handled; `within` is the agent it is a tool of. */
  failures: (step: { id: string; name?: string }, within?: string) => FailureReader | undefined;
  /** Scope key for this run's file blobs (the scoped run id, else the plan id). */
  runId: string;
  trace: TraceEntry[];
  /** Non-fatal per-step honesty notes keyed by step key, folded onto the matching {@link TraceEntry}. */
  stepWarnings: StepWarnings;
  /** Set only when recording is active (runId + recorder both provided). */
  record: { runId: string; recorder: RunRecorder } | null;
  /** Execution-time node overrides; null when the run carries none. */
  pins: Map<string, unknown> | null;
  /** Dry run (preview): no state-changing external call fires; delays/waits skip. */
  dryRun: DryRun;
  /** The scoped `workflow:env:session` channel agent steps stream to; null on non-chat runs. */
  chatChannelKey: string | null;
  /** Sub-workflow call depth — 0 at the top level, +1 per nested entry. */
  subWorkflowDepth: number;
  /** Where agent calls are counted in memory (the legacy engine, a run in process), ONE counter shared by reference
   *  across the whole run tree — bounds total sub-workflow WORK, which the per-branch depth cap cannot. */
  subWorkflowBudget: { remaining: number };
  /** Wait nodes that receive on their own step's topic, because another wait on theirs can be parked beside them. */
  routedWaits: ReadonlySet<object>;
  /** Whether an agent's sub-workflow calls are charged durably, inside their own steps, rather than counted in memory. */
  budgetCharged: boolean;
  /** The root of this run's tree, which its agents' sub-workflow calls are charged to. */
  subWorkflowRoot: string;
  /** The runs between the root and this one, this one last; empty for the root. */
  subWorkflowLineage: readonly string[];
  /** The called workflow this run is of; null at a top level. */
  calledWorkflowId: string | null;
  /** Whether an error lane runs under `<path><source id>#error/` rather than its source's own path. */
  ownErrorLanePaths: boolean;
  /** Whether skipped steps settle before any other starts, rather than each as its turn comes. */
  skippedStepsFirst: boolean;
  /** What this run's conditions may still read, counted in glue: a called run counts its own. */
  conditions: RunConditions;
  /** The per-run limits the run was admitted under, which every run it calls inherits; null when it has none. */
  limits: RunLimits | null;
  /** The run tree's one budget its every step is charged to; null when the run has no limits. */
  meter: RunMeter | null;
  /** This run's own loop rounds so far, counted in glue: a called run counts its own. */
  loopRounds: { used: number };
  /** What this run holds so far: a called run counts its own. */
  held: RunDataTotal;
  /** What the run tree's called runs hold together, handed on to each. */
  calledRunsData: CalledRunsData;
  /** The key of the Reply step that answered for this run; null until one has. A called run has its own. */
  answeredBy: string | null;
  /** The steps that had begun before a restart: what one sent then may have worked, whatever its next try says. */
  begunBefore: Set<string>;
  /** Their ops, by name. */
  opsBegunBefore: Set<string>;
  /** What this run takes over from the one it goes on from, and the steps of it that are over; null when it starts from the beginning. */
  taken: { over: TakenOver; steps: ReadonlySet<string> } | null;
  follower: RunFollower | null;
}

const ALREADY_ANSWERED = 'This run had already answered, so nobody gets this reply.';

// Take one call from an in-memory budget, or none once it is spent.
function spendInMemory(budget: { remaining: number }): boolean {
  if (budget.remaining <= 0) return false;
  budget.remaining -= 1;
  return true;
}

function subWorkflowBudgetSpent(): Error {
  return new Error(
    `This run has called other workflows ${MAX_SUB_WORKFLOW_INVOCATIONS} times, the most it may. Have its AI Agents call them less often.`,
  );
}

/** Run-time recursion bound on sub-workflow-as-tool nesting depth; exceeding it is a tool error. */
export const MAX_SUB_WORKFLOW_DEPTH = 8;

/** Tree-wide cap on total sub-workflow invocations per root run — the breadth guard depth can't give. */
export const MAX_SUB_WORKFLOW_INVOCATIONS = 64;

/** A leaf whose one durable op returns what the run's scope holds for it. */
export type SingleOpLeaf = 'action' | 'code' | 'callWorkflow';

/** What the run's scope holds for a leaf whose op returned `recorded`: an action's result carries it as `output`. */
export function leafScopeValue(kind: SingleOpLeaf, recorded: unknown): unknown {
  return kind === 'action' ? (recorded as { output?: unknown } | null)?.output : recorded;
}

/** The action-payload subset the executor needs — shared by `ActionNode` and `DagActionNode`, minus the error lane. */
export interface ExecutableAction {
  id: string;
  name?: string;
  actionId: string;
  props: Record<string, unknown>;
  auth?: unknown;
  onError?: 'continue';
  retry?: { maxAttempts: number; backoffMs: number };
}

/** The code-node fields the executor needs — the subset `DagCodeNode` carries (minus the error lane). */
export interface ExecutableCode {
  id: string;
  /** Runnable JavaScript (already transpiled at compile time). */
  code: string;
  takesVars?: true;
  onError?: 'continue';
  retry?: { maxAttempts: number; backoffMs: number };
}

/** The agent fields the executor needs — the subset `DagAgentNode` carries (its tools + model config). */
export interface ExecutableAgent {
  id: string;
  name?: string;
  systemPrompt: string;
  model: { provider: AgentProvider; model: string };
  maxSteps: number;
  input?: string;
  /** Test-run override (B5): `input` is a verbatim message, never resolved. */
  inputLiteral?: boolean;
  auth?: unknown;
  onError?: 'continue';
  retry?: { maxAttempts: number; backoffMs: number };
  tools: DagAgentTool[];
}

/** The call-workflow fields the executor needs — the subset `DagCallWorkflowNode` carries. */
export interface ExecutableCallWorkflow {
  id: string;
  workflowId: string;
  input: Record<string, unknown>;
  onError?: 'continue';
}

/** What a step keeps of its tries, so that they count over a restart. */
interface StepTries {
  /** Those that failed before the service last ended in the middle of the step. */
  before(): Promise<FailedTries | null>;
  count(tries: number): Promise<void>;
  /** A try after the first begins. */
  begins(): Promise<void>;
  failed(tries: number, then: AfterFailedTry): Promise<void>;
}

/** The per-node failure-policy fields shared by every leaf (action, code, agent, call-workflow, reply). */
interface LeafPolicy {
  id: string;
  onError?: 'continue';
}

/** A step's input as the provider takes it: its fields filled in, and the account references still to fill. */
type FilledInput = Pick<RunActionInput, 'props' | 'accountRefs'>;

/** Permissive open-object fallback tool `parameters`; `additionalProperties` is omitted deliberately
 *  (open is the JSON Schema default, and Gemini's OpenAPI-subset Schema has no such key). */
const OPEN_TOOL_SCHEMA: JsonSchema = { type: 'object', properties: {} };

/** First argument that is a non-blank string, else undefined — `''`/whitespace counts as absent. */
function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  for (const value of values) if (value !== undefined && value.trim() !== '') return value;
  return undefined;
}

/** The reply fields the executor needs — the subset `DagReplyNode` carries. */
export interface ExecutableReply {
  id: string;
  name?: string;
  answer: unknown;
  onError?: 'continue';
}

/** Durable-delay fields shared by `DelayNode` / `DagDelayNode`. */
export interface ExecutableDelay {
  id: string;
  ms: number;
}

/** Human-in-the-loop wait fields shared by `WaitForEventNode` / `DagWaitForEventNode`. */
export interface ExecutableWait {
  id: string;
  topic: string;
  timeoutMs: number;
}

/** Iteration fields shared by `ForEachNode` / `DagForEachNode` (the body is run by the caller). */
export interface ExecutableForEach {
  id: string;
  name?: string;
  items: string | unknown[];
  itemVar: string;
}

/** Condition-loop fields the executor needs — the subset `DagWhileNode` carries (the body is run by the caller). */
export interface ExecutableWhile {
  id: string;
  condition: Condition;
  maxIterations: number;
}

/** Where a run goes on when a step fails: `take` runs what the failure leads to, or says that it is a path of the step's own scope. */
export interface FailureRoute {
  endsRun: boolean;
  take: () => void | Promise<void>;
}

/** Control sentinel: thrown after a node's error lane runs to unwind the plan walk —
 *  `runProgram()` catches it and finishes the run `completed`. Not a real error. */
export class ErrorLaneHalt extends Error {
  constructor() {
    super('error lane completed');
    this.name = 'ErrorLaneHalt';
  }
}

/**
 * The per-node execution core beneath the gating-scheduler `DagInterpreter`: run
 * lifecycle, the durable provider seam, pin replay, and retry/continue-on-fail/error-lane
 * . Subclasses inject ONLY scheduling — per-node semantics live here alone.
 */
export abstract class BasePlanInterpreter {
  protected readonly logger = new Logger(this.constructor.name);
  protected readonly provider: ManagedIntegrationProvider;
  /** Sandbox for `orchestr:code` leaves; default-constructed when unwired. */
  protected readonly codeRunner: CodeRunner;
  /** Tool-aware model call for `orchestr:agent`; unbound → an agent step fails loudly. */
  protected readonly agentModel?: AgentModelPort;
  /** Describes an action tool's JSON-schema/description from its prop schema; optional. */
  protected readonly agentToolCatalog?: AgentToolCatalog;
  /** Live step-stream sink for `orchestr:agent`; unbound → the loop streams nothing. */
  protected readonly agentStepSink?: AgentStepSink;
  /** Sub-workflow runner, shared by the agent tool and the authored step; setter-injected
   *  because a constructor dep would be a module cycle. */
  protected subWorkflowRunner?: SubWorkflowRunner;
  /** Declared contract for a sub-workflow tool; setter-injected for the same cycle. */
  protected agentWorkflowCatalog?: AgentWorkflowCatalog;
  /** Who waits for the answer of a run this interpreter runs. */
  readonly answers = new RunAnswers();

  constructor(
    provider: ManagedIntegrationProvider,
    private readonly blobStore?: BlobStore,
    codeRunner?: CodeRunner,
    agentModel?: AgentModelPort,
    agentToolCatalog?: AgentToolCatalog,
    agentStepSink?: AgentStepSink,
    private readonly stepOutputMaxBytes: number = DEFAULT_STEP_OUTPUT_MAX_BYTES,
    private readonly heldData: HeldData = new HeldData(0),
  ) {
    this.provider = provider;
    this.codeRunner = codeRunner ?? defaultCodeRunner();
    this.agentModel = agentModel;
    this.agentToolCatalog = agentToolCatalog;
    this.agentStepSink = agentStepSink;
  }

  /** Bind the sub-workflow runner — called once by `RunsService`. */
  setSubWorkflowRunner(runner: SubWorkflowRunner): void {
    this.subWorkflowRunner = runner;
  }

  /** Bind the sub-workflow tool contract source — called once by `RunsService`. */
  setAgentWorkflowCatalog(catalog: AgentWorkflowCatalog): void {
    this.agentWorkflowCatalog = catalog;
  }

  /** Run a whole plan under the shared lifecycle envelope: context, scope, `schedule`, terminal record, blob cleanup. */
  protected async runProgram<N extends { id: string }>(
    plan: { id: string; nodes: N[] },
    opts: RunOptions,
    schedule: (nodes: N[], scope: Record<string, unknown>, path: string, ctx: RunContext) => Promise<void>,
    routedWaits: ReadonlySet<object>,
    whyTaken: RunContext['whyTaken'],
    failures: RunContext['failures'],
  ): Promise<RunResult> {
    const record = opts.runId && opts.recorder ? { runId: opts.runId, recorder: opts.recorder } : null;
    const subWorkflowRoot = opts.subWorkflowRoot ?? opts.runId ?? plan.id;
    const limits = opts.limits ?? null;
    const meter = limits ? (opts.meter ?? this.meterFor(record, subWorkflowRoot, limits)) : null;
    const substrate = opts.durable ?? new PassThroughDurableStep();
    const runId = opts.runId ?? plan.id;
    const called = opts.calledRunsData !== undefined;
    const startSize = (): number =>
      startHeldBytes(
        { plan, pins: opts.pins, initialScope: opts.initialScope, takenOver: opts.takenOver },
        !called,
      );
    const workspace = heldIn(opts.orgId, opts.externalUserId);
    const heldRun = this.heldData.open(
      runId,
      workspace,
      called ? () => 0 : startSize,
      called ? { root: subWorkflowRoot, again: opts.calledAgain === true } : undefined,
    );
    const opsBegunBefore = new Set<string>();
    const capped = new BegunBeforeDurableStep(
      new OutputCappedDurableStep(tracedSteps(substrate), this.stepOutputMaxBytes, heldRun),
      opsBegunBefore,
    );
    const metered = meter ? new MeteredDurableStep(capped, meter, subWorkflowRoot !== runId) : capped;
    const over = opts.takenOver;
    const ctx: RunContext = {
      durable: over ? new TakenOverDurableStep(metered, plan.id, over) : metered,
      externalUserId: opts.externalUserId,
      environment: opts.environment ?? null,
      environmentId: opts.environmentId ?? null,
      orgId: opts.orgId ?? null,
      planId: plan.id,
      whyTaken,
      failures,
      runId,
      trace: [],
      stepWarnings: new StepWarnings(),
      record,
      // A Map so membership survives a pinned `undefined`/`null` and a node id like "constructor".
      pins: opts.pins && Object.keys(opts.pins).length > 0 ? new Map(Object.entries(opts.pins)) : null,
      dryRun: opts.dryRun ?? false,
      chatChannelKey: opts.chatChannelKey ?? null,
      subWorkflowDepth: opts.subWorkflowDepth ?? 0,
      // A nested run inherits the root's counter by reference; a top-level run mints a fresh one.
      subWorkflowBudget: opts.subWorkflowBudget ?? { remaining: MAX_SUB_WORKFLOW_INVOCATIONS },
      routedWaits: opts.sharedTopicsByStep === false ? new Set() : routedWaits,
      budgetCharged: opts.budgetCharged === true,
      subWorkflowRoot,
      subWorkflowLineage: opts.subWorkflowLineage ?? [],
      calledWorkflowId: opts.calledWorkflowId ?? null,
      ownErrorLanePaths: opts.ownErrorLanePaths !== false,
      skippedStepsFirst: opts.skippedStepsFirst !== false,
      conditions: new RunConditions(this.stepOutputMaxBytes > 0 ? undefined : Infinity),
      limits,
      meter,
      loopRounds: { used: 0 },
      held: new RunDataTotal(this.stepOutputMaxBytes, opts.initialScope, opts.calledRunsData),
      calledRunsData: opts.calledRunsData ?? { bytes: 0, cost: 0 },
      answeredBy: null,
      begunBefore: new Set(),
      opsBegunBefore,
      taken: over ? { over, steps: new Set(Object.keys(over.steps)) } : null,
      follower: opts.follower ?? null,
    };
    const scope: Record<string, unknown> = { ...(opts.initialScope ?? {}) };
    this.logger.log(
      `run plan ${plan.id}: ${plan.nodes.filter(({ id }) => !isScopeStart(id)).length} node(s)`,
    );
    try {
      try {
        ctx.held.start();
        // No admission counted a called run's start: it is judged as a result is, inside its caller's step, which records a refusal.
        if (called) heldRun.take(startSize(), unfinishedCallRefused);
        await ctx.durable.root(() => schedule(plan.nodes, scope, '', ctx));
      } catch (err) {
        // An error lane ran to completion — the run is DONE and SUCCESSFUL.
        if (err instanceof ErrorLaneHalt) {
          await ctx.record?.recorder.runFinished(ctx.record.runId, withoutVariables(scope), null);
          return { planId: plan.id, outputs: withoutVariables(scope), trace: ctx.trace };
        }
        // Terminal state is written HERE, not by the caller, so a DBOS crash-resume
        // that finishes the workflow also finishes the record.
        if (ctx.durable.isCancellation(err)) {
          await ctx.record?.recorder.runUnwoundByCancel(ctx.record.runId);
        } else {
          await ctx.record?.recorder.runFinished(ctx.record.runId, null, errorMessage(err));
        }
        throw err;
      }
      await ctx.record?.recorder.runFinished(ctx.record.runId, withoutVariables(scope), null);
      return { planId: plan.id, outputs: withoutVariables(scope), trace: ctx.trace };
    } finally {
      ctx.held.release();
      heldRun.release();
      // Only reached at true completion: a `waitForEvent` pause is still awaiting inside
      // `schedule`, and a crash never runs `finally`, so a durable resume still finds the blobs.
      await this.cleanupBlobs(ctx.runId);
    }
  }

  // A run with history charges its tree's root row; one without, a test, counts in memory.
  private meterFor(record: RunContext['record'], root: string, limits: RunLimits): RunMeter {
    return record
      ? new DurableRunMeter(record.recorder, root, limits)
      : new InMemoryRunMeter(limits[RUN_STEPS]);
  }

  /** Best-effort removal of a run's file blobs; a cleanup failure never fails the run. */
  async cleanupBlobs(runId: string): Promise<void> {
    if (!this.blobStore) return;
    try {
      const removed = await this.blobStore.deleteRun(runId);
      if (removed > 0) this.logger.log(`run ${runId}: cleaned up ${removed} file blob(s)`);
    } catch (err) {
      this.logger.warn(`run ${runId}: file-blob cleanup failed: ${errorMessage(err)}`);
    }
  }

  /** Execute ONE action leaf — resolve refs / pin-replay / run through the durable provider seam. */
  protected executeAction(
    node: ExecutableAction,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
    onFailure: FailureRoute | null,
  ): Promise<void> {
    return this.executeLeaf(node, scope, path, ctx, 'action', onFailure, (stepKey) =>
      this.runAction(node, scope, stepKey, ctx),
    );
  }

  /** Execute ONE code leaf — run the snippet in the sandbox with the run scope as input. */
  protected executeCode(
    node: ExecutableCode,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
    onFailure: FailureRoute | null,
  ): Promise<void> {
    return this.executeLeaf(node, scope, path, ctx, 'code', onFailure, (stepKey) =>
      this.runCode(node, scope, stepKey, ctx),
    );
  }

  /** Execute ONE agent leaf — run the durable tool-calling loop, writing `{ text, steps, usage }` to scope. */
  protected executeAgent(
    node: ExecutableAgent,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
    onFailure: FailureRoute | null,
  ): Promise<void> {
    // A truncated result hands off to the error lane if there is one, else returns as a truncated success.
    const hasErrorLane = onFailure !== null;
    return this.executeLeaf(node, scope, path, ctx, 'agent', onFailure, async (stepKey) =>
      // Its model is called with somebody's key, so a dry run that may use none leaves the whole step out.
      holdsAccountsBack(ctx.dryRun)
        ? withheldAccount()
        : this.runAgentLoop(node, scope, stepKey, ctx, hasErrorLane),
    );
  }

  /**
   * Execute ONE call-workflow leaf — run the child nested and write its terminal output
   * to scope, so `{{<node id>}}` reads it exactly like any other step's result.
   */
  protected executeCallWorkflow(
    node: ExecutableCallWorkflow,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
    onFailure: FailureRoute | null,
  ): Promise<void> {
    return this.executeLeaf(node, scope, path, ctx, 'callWorkflow', onFailure, (stepKey) =>
      this.runSubWorkflow(node, scope, stepKey, ctx),
    );
  }

  // One sub-workflow as the parent's single durable checkpoint: no invocation budget, unlike an agent's call; depth bounds an indirect cycle.
  private async runSubWorkflow(
    node: ExecutableCallWorkflow,
    scope: Record<string, unknown>,
    stepKey: string,
    ctx: RunContext,
  ): Promise<unknown> {
    const runner = this.subWorkflowRunner;
    if (!runner) throw new Error('Sub-workflow steps are not available in this runtime');
    const unresolved = new Set<string>();
    const input = this.filled(ctx, stepKey, node.input, scope, unresolved, ctx.failures(node));
    await this.warn(ctx, stepKey, [...unresolved].map(unresolvedNote));
    try {
      return leafScopeValue(
        'callWorkflow',
        await this.subWorkflowStep(runner, ctx, scope, stepKey, () => ({
          workflowId: node.workflowId,
          input: input().props,
        })),
      );
    } catch (err) {
      if (!isCalledLoopTooLarge(err)) throw err;
      await this.warn(ctx, stepKey, [errorMessage(err)]);
      return undefined;
    }
  }

  // One sub-workflow call as its step; `admit`, when given, runs first inside the step, so a refusal is its recorded outcome.
  private subWorkflowStep(
    runner: SubWorkflowRunner,
    ctx: RunContext,
    scope: Record<string, unknown>,
    stepKey: string,
    call: () => SubWorkflowCall,
    admit?: () => Promise<void>,
    agentKey?: string,
  ): Promise<unknown> {
    const body = async (): Promise<unknown> => {
      stepIs('workflow');
      if (admit) await beforeSending(admit);
      const called = runner.run(call(), {
        externalUserId: ctx.externalUserId,
        environment: ctx.environment,
        environmentId: ctx.environmentId,
        orgId: ctx.orgId,
        parentRunId: ctx.runId,
        callKey: stepKey,
        depth: ctx.subWorkflowDepth,
        budget: ctx.subWorkflowBudget,
        dryRun: ctx.dryRun,
        ownErrorLanePaths: ctx.ownErrorLanePaths,
        skippedStepsFirst: ctx.skippedStepsFirst,
        budgetCharged: ctx.budgetCharged,
        rootRunId: ctx.subWorkflowRoot,
        lineage: ctx.subWorkflowLineage,
        limits: ctx.limits,
        meter: ctx.meter,
        calledRunsData: ctx.calledRunsData,
        variables: heldVariables(scope),
        stepOutputMaxBytes: this.stepOutputMaxBytes,
      });
      // Its step or time refusal is its caller's too, recorded as the caller's own outcome in the caller's words.
      return called.catch((err: unknown) => {
        const sent = sentBefore(err) === 'nothing' ? 'nothing' : undefined;
        throw havingSent(callersRefusal(err, ctx.subWorkflowRoot !== ctx.runId), sent);
      });
    };
    return this.inStep(ctx, stepKey, body, agentKey);
  }

  // Charge one agent call to the run tree's durable count, once per call however often its step runs, or refuse it.
  private async chargeSubWorkflowCall(ctx: RunContext, stepKey: string): Promise<void> {
    const record = ctx.record;
    const allowed = record
      ? await record.recorder.chargeSubWorkflowCall(
          ctx.subWorkflowRoot,
          `${ctx.runId}|${stepKey}`,
          MAX_SUB_WORKFLOW_INVOCATIONS,
          ctx.subWorkflowLineage,
        )
      : spendInMemory(ctx.subWorkflowBudget);
    if (!allowed) throw subWorkflowBudgetSpent();
  }

  /**
   * The shared leaf execution core for every work-bearing leaf: duplicate-id guard, pin replay
   * , recording, and the failure policy (error lane > `onError` > halt).
   */
  private async executeLeaf(
    node: LeafPolicy,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
    kind: 'action' | 'code' | 'agent' | 'callWorkflow' | 'reply',
    onFailure: FailureRoute | null,
    run: (stepKey: string) => Promise<unknown>,
    completed?: (stepKey: string, output: unknown) => Promise<void>,
  ): Promise<void> {
    if (Object.prototype.hasOwnProperty.call(scope, node.id)) {
      throw new Error(ctx.whyTaken(node.id) ?? `Duplicate node id "${node.id}" in plan ${ctx.planId}`);
    }
    const stepKey = `${path}${node.id}`;
    // A pinned node REPLAYS its captured output — the work never runs (no side
    // effects, no API hit), but the step is still recorded so downstream refs resolve.
    const isPinned = ctx.pins?.has(node.id) ?? false;
    const failure = failedBefore(ctx.taken?.over, stepKey);
    const work = (): Promise<unknown> => {
      if (failure !== undefined) return Promise.reject(new Error(failure));
      return isPinned ? this.replayPin(ctx, node.id) : run(stepKey);
    };
    try {
      const output = await this.recorded(ctx, stepKey, node.id, kind, work, isPinned);
      scope[node.id] = output;
      if (!isPinned) await completed?.(stepKey, output);
      this.traced(ctx, stepKey, node.id, output);
    } catch (err) {
      // A fatal error, a cancel among them, unwinds the run: no error lane or continue-on-fail may absorb it.
      if (ctx.durable.isFatal(err)) throw err;
      ctx.durable.throwIfCancelled();
      await this.stopIfRowEnded(ctx);
      // With neither an error lane nor continue-on-fail the throw halts the run.
      if (!onFailure && node.onError !== 'continue') throw err;
      // Capture the error into scope so `{{node.error.message}}` resolves. An agent that
      // exhausted `max_steps` carries its partial result — merge it so the lane can still
      // read `{{node.text}}` (the partial answer is never discarded).
      const partial = err instanceof AgentStepsExhausted ? err.result : undefined;
      const failure = { error: { message: errorMessage(err) }, __errored: true as const };
      const captured = { ...(partial ?? {}), ...ctx.held.hold(stepKey, failure) };
      scope[node.id] = captured;
      this.traced(ctx, stepKey, node.id, captured);
      if (ctx.record) await ctx.record.recorder.stepContinued(ctx.record.runId, stepKey, captured);
      // The error output WINS over `onError`: never both ways.
      await onFailure?.take();
      if (onFailure?.endsRun) throw new ErrorLaneHalt();
    }
  }

  /** Execute ONE Reply leaf: the first of a run to be recorded answers for it; a later one answers nobody. */
  protected async executeReply(
    node: ExecutableReply,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
  ): Promise<void> {
    const fill = async (stepKey: string): Promise<unknown> => {
      const unresolved = new Set<string>();
      const input = this.filled(ctx, stepKey, { answer: node.answer }, scope, unresolved, ctx.failures(node));
      await this.warn(ctx, stepKey, [...unresolved].map(unresolvedNote));
      return this.inStep(ctx, stepKey, () => Promise.resolve(input().props.answer ?? null));
    };
    // Only once the step is over: one that fails, its run's data grown too large, is no answer.
    await this.executeLeaf(node, scope, path, ctx, 'reply', null, fill, async (stepKey, value) => {
      if ((await this.answeredBy(ctx, stepKey)) === stepKey) this.answers.give(ctx.runId, { value });
      else await this.warn(ctx, stepKey, [ALREADY_ANSWERED]);
    });
  }

  // The step that answers for the run: `stepKey` if none has yet. The run's row settles it, so a replay reads the same.
  private async answeredBy(ctx: RunContext, stepKey: string): Promise<string> {
    if (ctx.answeredBy !== null) return ctx.answeredBy;
    const recorded = await ctx.record?.recorder.runAnswered(ctx.record.runId, stepKey);
    ctx.answeredBy ??= recorded ?? stepKey;
    return ctx.answeredBy;
  }

  /** Durable delay leaf (produces no scope output) — identical across interpreters. */
  protected async executeDelay(
    node: ExecutableDelay,
    _scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
  ): Promise<void> {
    const stepKey = `${path}${node.id}`;
    const waited = await this.recorded(ctx, stepKey, node.id, 'delay', async () => {
      // Dry run: don't actually make the preview wait.
      if (ctx.dryRun) return withheldDelay(node.ms);
      const due = await ctx.durable.delay(
        { name: `${ctx.planId}:${stepKey}`, stepKey, ms: node.ms },
        this.parkHooks(ctx, stepKey),
      );
      return due && { slept_until: due.toISOString() };
    });
    // Still no scope output, but a dry run's trace accounts for every step it did not carry out.
    if (ctx.dryRun) this.traced(ctx, stepKey, node.id, waited);
  }

  /** Human-in-the-loop wait leaf — identical across interpreters. */
  protected async executeWaitForEvent(
    node: ExecutableWait,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
  ): Promise<void> {
    if (Object.prototype.hasOwnProperty.call(scope, node.id)) {
      throw new Error(ctx.whyTaken(node.id) ?? `Duplicate node id "${node.id}" in plan ${ctx.planId}`);
    }
    const stepKey = `${path}${node.id}`;
    const record = ctx.record;
    const payload = await this.recorded(ctx, stepKey, node.id, 'waitForEvent', async () => {
      assertAnswerableTopic(node.id, node.topic);
      // Dry run: don't park the preview waiting for a human — return a stub.
      if (ctx.dryRun) return withheldWait();
      // With no run history there is no step to route an event by.
      const deliveryTopic = record && ctx.routedWaits.has(node) ? eventTopicFor(stepKey) : null;
      return ctx.durable.waitForEvent(
        {
          name: `${ctx.planId}:${stepKey}`,
          stepKey,
          topic: node.topic,
          deliveryTopic,
          timeoutMs: node.timeoutMs,
        },
        this.parkHooks(ctx, stepKey),
      );
    });
    scope[node.id] = payload;
    this.traced(ctx, stepKey, node.id, payload);
  }

  private traced(ctx: RunContext, stepKey: string, node: string, output: unknown): void {
    const warnings = ctx.stepWarnings.of(stepKey);
    ctx.trace.push({
      nodeId: stepKey,
      node,
      ...(ctx.dryRun ? { output } : {}),
      ...(warnings.length ? { warnings } : {}),
    });
  }

  private parkHooks(ctx: RunContext, stepKey: string): ParkHooks {
    const record = ctx.record;
    return {
      parked: async (park) =>
        (await record?.recorder.stepWaiting(
          record.runId,
          stepKey,
          park.topic,
          park.durationMs,
          park.deliveryTopic,
          park.due,
        )) ?? null,
      resumed: async (answered) => {
        await record?.recorder.stepResumed(record.runId, stepKey, answered);
      },
    };
  }

  /**
   * Run ONE loop round and return only the outputs the body NEWLY produced, a skipped step's left out. Shared by both loop
   * drivers; `childScope` is left mutated so a caller can evaluate a post-round condition on it.
   */
  private async runRound(
    childScope: Record<string, unknown>,
    childPath: string,
    runBody: (childScope: Record<string, unknown>, childPath: string) => Promise<void>,
  ): Promise<Record<string, unknown>> {
    const inherited = new Set(Object.keys(childScope));
    await runBody(childScope, childPath);
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(childScope)) {
      if (!inherited.has(key) && value !== undefined) output[key] = value;
    }
    return output;
  }

  /**
   * Per-item iteration: run `body` once per element in a child scope (item + index bound);
   * the node's output is the array of per-iteration outputs.
   */
  protected async executeForEach(
    node: ExecutableForEach,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
    runBody: (childScope: Record<string, unknown>, childPath: string) => Promise<void>,
  ): Promise<void> {
    const from = listScope(ctx.taken?.over, `${path}${node.id}`, scope);
    const resolved = resolveReference(
      node.items,
      from,
      undefined,
      this.inputBudget(`forEach "${node.id}"`),
      undefined,
      ctx.failures(node),
    );
    if (!Array.isArray(resolved)) throw noListToGoThrough(node.name ?? node.id, resolved);
    const items: unknown[] = resolved;
    ctx.follower?.looped(`${path}${node.id}`, from);
    const max = ctx.limits?.[RUN_LOOP_ROUNDS] ?? null;
    if (max !== null) {
      const left = max - ctx.loopRounds.used;
      if (items.length > left) throw forEachLimitReached(node.id, items.length, left, max);
      ctx.loopRounds.used += items.length;
    }
    const perIteration: Record<string, unknown>[] = [];
    for (let i = 0; i < items.length; i++) {
      const childScope: Record<string, unknown> = { ...scope, ...itemRound(node.itemVar, items[i], i) };
      perIteration.push(await this.runRound(childScope, `${path}${node.id}#${i}/`, runBody));
    }
    scope[node.id] = perIteration;
  }

  /**
   * DO-WHILE iteration: round 1 always runs, then `condition` is tested after each round
   * against that round's child scope; `maxIterations` is a hard clean stop (the infinite-loop guarantee).
   * Each round's scope is seeded with `{{<loop id>}}` (prior rounds), `{{loopRound}}` and `{{loopPrev}}`.
   */
  protected async executeWhile(
    node: ExecutableWhile,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
    runBody: (childScope: Record<string, unknown>, childPath: string) => Promise<void>,
  ): Promise<void> {
    const perRound: Record<string, unknown>[] = [];
    const max = ctx.limits?.[RUN_LOOP_ROUNDS] ?? null;
    for (let round = 0; round < node.maxIterations; round++) {
      if (max !== null) {
        if (ctx.loopRounds.used >= max) throw whileLimitReached(node.id, max);
        ctx.loopRounds.used += 1;
      }
      const childScope: Record<string, unknown> = {
        ...scope,
        [node.id]: [...perRound],
        ...whileRound(round, round > 0 ? perRound[round - 1] : undefined),
      };
      // `runRound` leaves `childScope` carrying this round's body outputs, so the
      // post-round do-while condition below reads them (e.g. `{{poll.body.ready}}`).
      perRound.push(await this.runRound(childScope, `${path}${node.id}#${round}/`, runBody));
      const unresolved = new Set<string>();
      const decision = `${path}${node.id}#${round}:condition`;
      const holds = (): boolean =>
        evaluateCondition(
          node.condition,
          childScope,
          (ref) => unresolved.add(ref),
          this.conditionBudget(ctx, `while "${node.id}"`),
          ctx.failures(node),
        );
      const again = this.routed(ctx, decision, () => (holds() ? 0 : 1)) === 0;
      await this.recordUndecidableRouting(ctx, decision, node.id, 'if', again ? 0 : 1, unresolved);
      if (!again) break;
    }
    scope[node.id] = perRound;
  }

  /** Concurrent branches: each runs on its own scope copy; new outputs merge back afterwards. */
  protected async executeParallel(
    node: { id: string },
    branchCount: number,
    scope: Record<string, unknown>,
    path: string,
    ctx: RunContext,
    runBranch: (branchScope: Record<string, unknown>, index: number, childPath: string) => Promise<void>,
  ): Promise<void> {
    const branchScopes = Array.from({ length: branchCount }, () => ({ ...scope }));
    // Every branch settles before one's failure ends the node, so nothing is still running as the run unwinds.
    const outcomes = await ctx.durable.joinAll(
      branchScopes.map((branchScope, i) =>
        ctx.durable.spawn(() => runBranch(branchScope, i, `${path}${node.id}|${i}/`)),
      ),
    );
    const failures = outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome.error]));
    // A fatal failure wins over any other, an error lane's halt included.
    if (failures.length > 0) throw failures.find((error) => ctx.durable.isFatal(error)) ?? failures[0];
    // Merge each branch's new outputs back into the shared scope.
    for (const branchScope of branchScopes) {
      for (const key of Object.keys(branchScope)) {
        if (!Object.prototype.hasOwnProperty.call(scope, key)) scope[key] = branchScope[key];
      }
    }
  }

  /** Run one step with history recording (started → finished/error) when active. */
  private async recorded<T>(
    ctx: RunContext,
    stepKey: string,
    nodeId: string,
    kind: RuntimeStepKind,
    fn: () => Promise<T>,
    pinned = false,
  ): Promise<T> {
    if (!ctx.record) return ctx.held.hold(stepKey, await fn());
    const { runId, recorder } = ctx.record;
    const over = ctx.taken?.steps.has(stepKey) === true;
    if (!(await recorder.stepStarted(runId, stepKey, nodeId, kind, pinned, over))) {
      ctx.begunBefore.add(stepKey);
    }
    try {
      const output = ctx.held.hold(stepKey, await fn());
      await recorder.stepFinished(runId, stepKey, output, null);
      return output;
    } catch (err) {
      // A workflow the step called can end with the run before this run's own substrate has heard of it.
      const interrupted = ctx.durable.isCancellation(err) || err instanceof RunCancelledError;
      if (interrupted) await recorder.stepInterrupted(runId, stepKey);
      else await recorder.stepFinished(runId, stepKey, null, errorMessage(err), refusedKeyIn(err));
      throw err;
    }
  }

  // One op of a step: refused in its recorded body once the service has gone down too often while the step ran, so a replay says the same. `agentKey` names the agent a model turn or tool call is part of, whose strikes are counted anew once one ends.
  private inStep<T>(ctx: RunContext, opKey: string, body: () => Promise<T>, agentKey?: string): Promise<T> {
    const name = `${ctx.planId}:${opKey}`;
    if (ctx.begunBefore.has(agentKey ?? opKey)) ctx.opsBegunBefore.add(name);
    return ctx.durable.run(name, async () => {
      if (!ctx.record) return body();
      const { runId, recorder } = ctx.record;
      const refused = await recorder.stepRefusal({
        runId,
        stepKey: agentKey ?? opKey,
        root: ctx.subWorkflowRoot,
        workflow: ctx.calledWorkflowId,
      });
      if (refused !== null) throw new Error(refused);
      try {
        return await body();
      } finally {
        if (agentKey !== undefined) await recorder.stepMovedOn(runId, agentKey);
      }
    });
  }

  /** What one step's references may fill in; `where` names a step that has no row of its own. */
  protected inputBudget(where?: string): StepInputBudget {
    return new StepInputBudget(this.stepOutputMaxBytes, where);
  }

  /** What one If, switch or while round may fill in, and its run's conditions may read in all. */
  protected conditionBudget(ctx: RunContext, where: string): ConditionBudget {
    return new ConditionBudget(ctx.conditions, this.stepOutputMaxBytes, where);
  }

  // A step's fields with their references filled in, and `given`, which is data, laid over them as it is. One too large
  // is refused as the step's body asks for them, so the refusal is the step's recorded outcome, and a step that has one
  // already replays its own. So does one an earlier run did, whose fields may read a step that now comes later.
  private filled(
    ctx: RunContext,
    opKey: string,
    fields: Record<string, unknown>,
    scope: Record<string, unknown>,
    unresolved: Set<string>,
    failures: FailureReader | undefined,
    given?: Record<string, unknown>,
  ): () => FilledInput {
    const own = given ? without(fields, given) : fields;
    const fill = (onUnresolved?: UnresolvedRefSink, readAccount?: AccountReader): Record<string, unknown> => {
      const budget = this.inputBudget();
      const props = resolveReferences(own, scope, onUnresolved, budget, readAccount, failures);
      return given ? budget.whole({ ...props, ...given }) : props;
    };
    try {
      const props = fill((ref) => unresolved.add(ref));
      const accountFields = accountRefFields(own);
      const input: FilledInput =
        accountFields.length === 0
          ? { props }
          : { props, accountRefs: { fields: accountFields, fill: (read) => fill(undefined, read) } };
      return () => input;
    } catch (err) {
      if (!isStepInputTooLarge(err) && !hasAnswer(ctx.taken?.over, opKey)) throw err;
      return () => {
        throw err;
      };
    }
  }

  /**
   * Execute one (non-pinned) action through the durable provider seam — one checkpoint per action;
   * the path keeps loop iterations distinct so DBOS can't hand iteration N iteration 0's result.
   */
  private async runAction(
    node: ExecutableAction,
    scope: Record<string, unknown>,
    stepKey: string,
    ctx: RunContext,
  ): Promise<unknown> {
    // Honesty: collect full-string `{{ref}}`s that resolved to nothing. Never changes
    // the resolved props or fails the step.
    const unresolved = new Set<string>();
    const input = this.filled(ctx, stepKey, node.props, scope, unresolved, ctx.failures(node));
    this.follows(ctx, stepKey, () => fieldsOf(node.actionId, input().props, node.auth));
    // The retry loop lives INSIDE the single durable step body: DBOS
    // keeps one checkpoint per node and never memoises a mid-retry throw.
    const result = await this.inStep(ctx, stepKey, async () => {
      const filled = await beforeSending(input);
      return this.runWithRetry(node.retry, ctx, this.triesOf(stepKey, ctx), () =>
        this.provider.runAction({
          externalUserId: ctx.externalUserId,
          actionId: node.actionId,
          ...filled,
          auth: node.auth,
          stepName: node.name ?? node.id,
          runId: ctx.runId,
          idempotencyKey: this.requestKey(ctx, stepKey, () =>
            fieldsOf(node.actionId, filled.props, node.auth),
          ),
          dryRun: ctx.dryRun,
          environment: ctx.environment,
          environmentId: ctx.environmentId,
          orgId: ctx.orgId,
        }),
      );
    });
    await this.warn(ctx, stepKey, [
      ...[...unresolved].map(unresolvedNote),
      ...(Array.isArray(result.warnings) ? result.warnings : []),
    ]);
    return leafScopeValue('action', result);
  }

  /**
   * Execute one (non-pinned) code leaf: hand the sandbox the run scope as `steps`
   * (+ a `trigger` alias). The runner JSON-copies the scope, so the snippet cannot mutate it.
   */
  private async runCode(
    node: ExecutableCode,
    scope: Record<string, unknown>,
    stepKey: string,
    ctx: RunContext,
  ): Promise<unknown> {
    const steps = node.takesVars ? scope : withoutVariables(scope);
    const input: CodeInput = { steps, trigger: scope.trigger };
    const recorded = await this.inStep(ctx, stepKey, () => {
      stepIs('code');
      return this.runWithRetry(node.retry, ctx, this.triesOf(stepKey, ctx), () =>
        this.codeRunner.run({ code: node.code, input }),
      );
    });
    return leafScopeValue('code', recorded);
  }

  /**
   * The durable tool-calling agent loop — model call, then each requested tool, each
   * its own durable step keyed distinctly per round so a crash-resume never re-fires a side effect.
   * A throwing tool is fed back as an error (§7); only exhausting `max_steps` throws
   * {@link AgentStepsExhausted}, which the leaf machinery routes to the error lane.
   */
  private async runAgentLoop(
    node: ExecutableAgent,
    scope: Record<string, unknown>,
    stepKey: string,
    ctx: RunContext,
    hasErrorLane: boolean,
  ): Promise<AgentResult> {
    const model = this.agentModel;
    if (!model) {
      throw new Error(`Agent "${node.id}" cannot run: no tool-aware model call is configured`);
    }
    // One an earlier run finished ends as its record does: whatever its settings are now, it asks and calls nobody.
    const over = stepOver(ctx.taken?.over, stepKey);
    const turns = over ? turnsTaken(ctx.taken?.over, stepKey) : node.maxSteps;
    const tools = over ? [] : await this.buildToolSchemas(node.tools, ctx);
    const buffer: AgentMessage[] = [];
    // First user message: the `input` expression resolved against scope, else the trigger
    // payload; `inputLiteral` (test runs) passes verbatim — a typed task is not an expression.
    const unresolvedInput = new Set<string>();
    const inputValue =
      node.input !== undefined
        ? node.inputLiteral || over
          ? node.input
          : resolveReference(
              node.input,
              scope,
              (ref) => unresolvedInput.add(ref),
              this.inputBudget(),
              undefined,
              ctx.failures(node),
            )
        : scope.trigger;
    const authored = [node.input, node.systemPrompt, node.tools.map((tool) => tool.description)];
    await this.warn(ctx, stepKey, [
      ...[...unresolvedInput].map(unresolvedNote),
      ...accountRefFields(authored).slice(0, 1).map(accountNotFilledNote),
    ]);
    buffer.push({ role: 'user', content: renderAgentContent(inputValue) });

    const steps: AgentStep[] = [];
    const usage: Usage = {};
    // The bytes of every tool result kept so far, as the model reads them.
    let returned = 0;
    let noted = false;

    // The step's attempts: one, and one more for each time any of its model calls was made again.
    let attempts = 1;
    const ask = (call: string, offered: ToolSchema[]): Promise<ModelTurn> => {
      const before = attempts - 1;
      const count = (tries: number): Promise<void> => {
        attempts = before + tries;
        return this.recordAttempts(ctx, stepKey, attempts);
      };
      const kept = this.triesOf(stepKey, ctx);
      const tries: StepTries = {
        ...{ before: () => Promise.resolve(null), begins: () => kept.begins(), count },
        failed: (n, then) => {
          if ('error' in then) return count(n);
          attempts = before + n;
          return kept.failed(attempts, then);
        },
      };
      const request = {
        provider: node.model.provider,
        model: node.model.model,
        system: node.systemPrompt,
        messages: buffer,
        tools: offered,
      };
      const body = (): Promise<ModelTurn> => {
        stepIs('model');
        return this.runWithRetry(
          node.retry,
          ctx,
          tries,
          () => model.call(request, this.agentModelAuth(node, ctx)),
          (err) => model.askAgainIn(err),
        );
      };
      return this.inStep(ctx, `${stepKey}#${call}:model`, body, stepKey);
    };

    // `max_steps` caps the rounds, so an always-tool-calling model provably terminates.
    for (let round = 0; round < turns; round++) {
      const turn = await ask(String(round), tools);
      addUsage(usage, turn.usage);
      this.emitAgentStep(steps, ctx, { kind: 'model', text: turn.text });

      if (turn.toolCalls.length === 0) {
        const text = turn.text ?? '';
        this.emitAgentStep(steps, ctx, { kind: 'final', text });
        return { text, steps, usage };
      }

      buffer.push({ role: 'assistant', content: turn.text ?? '', toolCalls: turn.toolCalls });
      const written = noted ? undefined : referenceWrittenIn(turn.toolCalls, node.tools, scope);
      if (written !== undefined) {
        noted = true;
        await this.warn(ctx, stepKey, [sentAsTextNote(written)]);
      }
      for (const call of turn.toolCalls) {
        let output: unknown;
        let leftOut = TOOL_RESULT_LEFT_OUT;
        const callKey = `${stepKey}#${round}:tool:${call.id}`;
        try {
          output = over
            ? await this.inStep(ctx, callKey, () => Promise.reject(new Error(TOOL_RESULT_LEFT_OUT)), stepKey)
            : await this.invokeAgentTool(node, call, scope, stepKey, callKey, ctx);
          ctx.follower?.gave(stepKey, callKey, { output });
        } catch (err) {
          if (ctx.durable.isFatal(err)) throw err;
          // §7: a tool error is fed back as its result — the model may recover within the budget.
          const message = isCalledLoopTooLarge(err) ? TOOL_RESULT_LEFT_OUT : errorMessage(err);
          output = { error: { message } };
          ctx.follower?.gave(stepKey, callKey, { error: { message, sent: 'nothing' } });
          // Its own words, for the call may never have been made.
          leftOut = cutText(message, 500);
        }
        let content = renderAgentContent(output);
        const bytes = Buffer.byteLength(content);
        // `steps` and `buffer` both keep a result until the agent ends; the call's own record stays whole.
        if (this.stepOutputMaxBytes > 0 && returned + bytes > this.stepOutputMaxBytes) {
          output = { error: { message: leftOut } };
          content = renderAgentContent(output);
        } else {
          returned += bytes;
        }
        this.emitAgentStep(steps, ctx, { kind: 'tool', tool: call.name, input: call.input, output });
        buffer.push({ role: 'tool', toolCallId: call.id, content });
      }
    }

    // §7 — `max_steps` hit without a final answer: one last model call with NO tools forces a
    // natural-language close-out from the running buffer rather than discarding the partial.
    const synth = await ask('final', []);
    addUsage(usage, synth.usage);
    const text = synth.text ?? '';
    this.emitAgentStep(steps, ctx, { kind: 'final', text });
    const result: AgentResult = { text, steps, usage, truncated: true };

    // With a lane present the throw hands off to it CARRYING the partial (§7); with no lane
    // the truncated result is returned as a bounded success.
    if (over ? over.failed : hasErrorLane)
      throw new AgentStepsExhausted(turns, ctx.held.hold(stepKey, result));
    return result;
  }

  /**
   * The auth context each model call receives: the node's connection + tenant + the
   * run's env scope. The model port, not the interpreter, owns the env-slot-wins decision.
   */
  private agentModelAuth(node: ExecutableAgent, ctx: RunContext): AgentModelAuth {
    return {
      connection: node.auth,
      externalUserId: ctx.externalUserId,
      environment: ctx.environment,
      environmentId: ctx.environmentId,
      orgId: ctx.orgId,
      stepName: node.name ?? node.id,
      dryRun: ctx.dryRun,
    };
  }

  /**
   * Record ONE agent step and publish it to the live SSE side-channel. `step_index` is
   * per-invocation, NOT the stream dedup key — the bus stamps its own session-unique `seq`.
   */
  private emitAgentStep(steps: AgentStep[], ctx: RunContext, step: Omit<AgentStep, 'step_index'>): void {
    const recorded: AgentStep = { step_index: steps.length, ...step };
    steps.push(recorded);
    this.publishAgentStep(ctx, recorded);
  }

  /**
   * Publish one recorded step to the run's scoped chat channel — best-effort live UX, with the head of a large value only.
   * A publish failure is swallowed: the durable run's recorded `steps[]` is the source of truth.
   */
  private publishAgentStep(ctx: RunContext, step: AgentStep): void {
    const channelKey = ctx.chatChannelKey;
    // Once the chat has its answer, the session's channel is its next message's.
    if (!channelKey || !this.agentStepSink || ctx.answeredBy !== null) return;
    try {
      const [input, output] = [headWhenLarge(step.input), headWhenLarge(step.output)];
      this.agentStepSink.publish(channelKey, { ...step, input, output });
    } catch (err) {
      this.logger.warn(`agent step stream publish failed: ${errorMessage(err)}`);
    }
  }

  /**
   * Resolve + invoke ONE tool the model requested, as a durable step: an action tool through the
   * provider seam, a sub-workflow tool through the injected runner. Throws on an
   * unknown tool name or unbound runner — the loop catches it and feeds it back.
   */
  private async invokeAgentTool(
    node: ExecutableAgent,
    call: { id: string; name: string; input: unknown },
    scope: Record<string, unknown>,
    agentKey: string,
    stepKey: string,
    ctx: RunContext,
  ): Promise<unknown> {
    const tool = node.tools.find((t) => t.name === call.name);
    if (!tool) throw new Error(`Agent requested an unknown tool "${call.name}"`);

    if (tool.kind === 'workflow') {
      const runner = this.subWorkflowRunner;
      if (!runner) throw new Error('sub-workflow tools are not available in this runtime');
      const target = { workflowId: tool.workflowId, input: call.input };
      // BREADTH guard: charged HERE because this is where unbounded fan-out can come from — how often a MODEL calls is
      // its own choice. The sequenced engine charges inside the call's step; the legacy one in its glue, as it always has.
      if (ctx.budgetCharged) {
        return this.subWorkflowStep(
          runner,
          ctx,
          scope,
          stepKey,
          () => target,
          () => this.chargeSubWorkflowCall(ctx, stepKey),
          agentKey,
        );
      }
      // Check-then-decrement with NO await between, so concurrent tool calls can't both slip past.
      if (!spendInMemory(ctx.subWorkflowBudget)) throw subWorkflowBudgetSpent();
      // The whole sub-run is the parent's single checkpoint and runs AS the caller (same tenant +
      // env scope). `callKey` + `parentRunId` seed a deterministic sub-run id so a crash re-run
      // re-issues the SAME step idempotency keys — the SDK rail dedupes on them, but the
      // Composio rail carries none, so a non-idempotent Composio sub-step is at-least-once.
      return this.subWorkflowStep(runner, ctx, scope, stepKey, () => target, undefined, agentKey);
    }

    // Action tool: its own fields are filled like any action's; the model's input goes over them as the model wrote it.
    const modelInput =
      call.input !== null && typeof call.input === 'object' && !Array.isArray(call.input)
        ? (call.input as Record<string, unknown>)
        : {};
    const unresolved = new Set<string>();
    const reader = ctx.failures({ id: tool.name, name: tool.stepName }, node.id);
    const input = this.filled(ctx, stepKey, tool.props, scope, unresolved, reader, modelInput);
    await this.warn(ctx, stepKey, [...unresolved].map(unresolvedNote));
    this.follows(ctx, stepKey, () => fieldsOf(tool.actionId, input().props, tool.auth));
    const body = async (): Promise<RunActionResult> => {
      const filled = await beforeSending(input);
      return this.provider.runAction({
        externalUserId: ctx.externalUserId,
        actionId: tool.actionId,
        ...filled,
        auth: tool.auth,
        stepName: tool.stepName ?? tool.name,
        runId: ctx.runId,
        idempotencyKey: this.requestKey(ctx, stepKey, () => fieldsOf(tool.actionId, filled.props, tool.auth)),
        dryRun: ctx.dryRun,
        environment: ctx.environment,
        environmentId: ctx.environmentId,
        orgId: ctx.orgId,
      });
    };
    const { output } = await this.inStep(ctx, stepKey, body, agentKey);
    return output;
  }

  /**
   * Build the tool schemas the model call receives: an action tool's is derived from
   * its prop schema via the optional catalog, a sub-workflow tool's is declared. Author text wins.
   */
  private async buildToolSchemas(tools: DagAgentTool[], ctx: RunContext): Promise<ToolSchema[]> {
    return Promise.all(
      tools.map(async (tool) => {
        if (tool.kind === 'workflow') {
          // What the sub-workflow DECLARES about being called; never inferred from its expressions,
          // which would publish a contract nobody wrote down.
          const declared = await this.agentWorkflowCatalog?.describeWorkflow(
            tool.workflowId,
            ctx.environmentId,
          );
          // Never emit an empty description — it is the top degrader of model tool selection.
          return {
            name: tool.name,
            description:
              firstNonEmpty(tool.description, declared?.description) ?? `Runs the ${tool.name} workflow`,
            parameters: tool.parameters ?? declared?.parameters ?? OPEN_TOOL_SCHEMA,
          };
        }
        const described = this.agentToolCatalog?.describeAction(tool.actionId);
        // Author override → catalog description → the action id as a last-resort non-empty label.
        return {
          name: tool.name,
          description: firstNonEmpty(tool.description, described?.description) ?? tool.actionId,
          parameters: described?.parameters ?? OPEN_TOOL_SCHEMA,
        };
      }),
    );
  }

  /**
   * Run `attempt` under the retry policy: up to `maxAttempts` tries with in-process back-off, or the longer
   * wait `askAgainIn` answers for a failure; null ends the tries. `kept` hears how many went out, and goes on
   * from those that failed before a restart: a try cut off is made again, and a step with none left fails as it did.
   */
  private async runWithRetry<T>(
    retry: { maxAttempts: number; backoffMs: number } | undefined,
    ctx: RunContext,
    kept: StepTries,
    attempt: () => Promise<T>,
    askAgainIn: (err: unknown) => number | null = () => 0,
  ): Promise<T> {
    const maxAttempts = retry?.maxAttempts ?? 1;
    const backoffMs = retry?.backoffMs ?? 0;
    const before = maxAttempts > 1 ? await kept.before() : null;
    if (before && before.error !== null) throw new Error(before.error);
    if (before) await this.waitForNextTry(before.waitMs, ctx);
    let sent: Sent | undefined = 'nothing';
    for (let tries = Math.min((before?.tries ?? 0) + 1, maxAttempts); ; tries++) {
      if (tries > 1) await kept.begins();
      try {
        const result = await attempt();
        if (tries > 1) await kept.count(tries);
        return result;
      } catch (err) {
        // A run that ends says nothing about the step.
        if (ctx.durable.isFatal(err)) {
          if (maxAttempts > 1) await kept.count(tries);
          throw err;
        }
        sent = bothSent(sent, sentBefore(err));
        // An input too large is as large on the next try.
        const asked = tries < maxAttempts && !isTooLargeToRead(err) ? askAgainIn(err) : null;
        if (asked === null) {
          if (maxAttempts > 1) await kept.failed(tries, { error: errorMessage(err) });
          throw havingSent(err, sent);
        }
        const againInMs = Math.max(backoffMs, Math.min(asked, RETRY_WAIT_MAX_MS));
        // Counted before the wait, so a cancel that ends the retries still leaves how many went out.
        await kept.failed(tries, { againInMs });
        await this.waitForNextTry(againInMs, ctx);
      }
    }
  }

  /** Wait `ms` before the next try, unless a cancel or a limit ends the run: one that lands meanwhile is seen within a poll. */
  private async waitForNextTry(ms: number, ctx: RunContext): Promise<void> {
    let left = ms;
    do {
      const wait = Math.min(left, WAKE_POLL_MS);
      if (wait > 0) await ctx.durable.waitInStep(wait);
      left -= wait;
      // No attempt starts after either, on either rail, its caller's included.
      ctx.durable.throwIfCancelled();
      await this.stopIfRowEnded(ctx);
    } while (left > 0);
  }

  private async replayPin(ctx: RunContext, nodeId: string): Promise<unknown> {
    // A replay fires nothing, but nothing replays after a cancel either: it would read as the run going on.
    ctx.durable.throwIfCancelled();
    await this.stopIfRowEnded(ctx);
    return ctx.pins!.get(nodeId);
  }

  private async stopIfRowEnded(ctx: RunContext): Promise<void> {
    if (ctx.record && (await ctx.record.recorder.isStopped(ctx.record.runId))) {
      throw ctx.durable.cancelSeenOnRow();
    }
  }

  // Stable across a DBOS crash-replay, so a re-run dedupes side effects; an earlier run's for the request it never got an answer to.
  private requestKey(ctx: RunContext, stepKey: string, fields: () => string): string {
    return requestKey(ctx.taken?.over, stepKey, `${ctx.runId}:${stepKey}`, fields);
  }

  private follows(ctx: RunContext, stepKey: string, fields: () => string): void {
    ctx.follower?.requests(stepKey, this.requestKey(ctx, stepKey, fields), fields);
  }

  private triesOf(stepKey: string, ctx: RunContext): StepTries {
    return {
      before: async () => (await ctx.record?.recorder.failedTries(ctx.record.runId, stepKey)) ?? null,
      count: (tries) => this.recordAttempts(ctx, stepKey, tries),
      begins: async () => ctx.record?.recorder.stepTryBegins(ctx.record.runId, stepKey),
      failed: async (tries, then) =>
        ctx.record?.recorder.stepTryFailed(ctx.record.runId, stepKey, tries, then),
    };
  }

  private async recordAttempts(ctx: RunContext, stepKey: string, attempts: number): Promise<void> {
    if (ctx.record) await ctx.record.recorder.stepAttempts(ctx.record.runId, stepKey, attempts);
  }

  /** The output the router or While round `key` leaves by: the one it left by in the run this one goes on from, else what `decide` answers. */
  protected routed(ctx: RunContext, key: string, decide: () => number): number {
    const over = ctx.taken?.over;
    const port = routeTaken(over, key) ?? decide();
    const held = routeHeld(over, key);
    if (held && held.port !== port) throw new Error(decidedAgainstFinished(held.name));
    ctx.follower?.routed(key, port);
    return port;
  }

  /**
   * Record a routing decision that could NOT fully resolve its condition. `if`/`switch` are pure and
   * settle without a step row, so an unresolvable operand had nowhere to be reported and silently
   * chose a branch. Only the unresolved case is recorded — a healthy branch is not worth a row per
   * loop iteration.
   */
  protected async recordUndecidableRouting(
    ctx: RunContext,
    stepKey: string,
    nodeId: string,
    kind: 'if' | 'switch',
    selectedPort: number,
    refs: ReadonlySet<string>,
  ): Promise<void> {
    if (refs.size === 0) return;
    const output = { selected_port: selectedPort };
    if (ctx.record) {
      const { runId, recorder } = ctx.record;
      await recorder.stepStarted(runId, stepKey, nodeId, kind, false);
      await recorder.stepFinished(runId, stepKey, output, null);
    }
    await this.warn(ctx, stepKey, [...refs].map(unresolvedNote));
    this.traced(ctx, stepKey, nodeId, output);
  }

  /**
   * Add non-fatal honesty warnings to a step. The recorder UPSERTs the whole array per step, so a
   * second write must carry the first's — every site funnels through here for that reason.
   */
  private async warn(ctx: RunContext, stepKey: string, notes: string[]): Promise<void> {
    if (notes.length === 0) return;
    ctx.held.hold(stepKey, ctx.stepWarnings.add(stepKey, notes));
    if (ctx.record) {
      await ctx.record.recorder.stepWarnings(ctx.record.runId, stepKey, ctx.stepWarnings.of(stepKey));
    }
  }
}

const decidedAgainstFinished = (router: string): string =>
  `"${router}" now takes another way than in the earlier run, whose steps on that way are done and can't be taken back. Run it again from the beginning, or finish it by hand.`;

/** The one phrasing for a full-string `{{ref}}` that resolved to nothing. */
const unresolvedNote = (ref: string): string => `Reference {{${ref}}} resolved to nothing.`;

const without = (fields: Record<string, unknown>, given: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([name]) => !Object.hasOwn(given, name)));

/** The failure of a loop whose Items gave something else than a list; text is never read as one (it may come from outside the workflow). */
function noListToGoThrough(loop: string, given: unknown): Error {
  const start = `The loop "${loop}" has no list to go through: its Items gave`;
  if (typeof given === 'string') {
    return new Error(
      `${start} text. Write a list as ["ana", "ben"], or turn the text into one in a Code step before the loop.`,
    );
  }
  if (given === undefined || given === null) return new Error(`${start} nothing.`);
  return new Error(`${start} ${typeof given === 'object' ? 'an object' : `a ${typeof given}`}.`);
}

/** Render an agent message's content as text for the model (a string stays verbatim; else JSON). */
function renderAgentContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    // Never crash the loop over rendering a circular/BigInt tool result.
    return '[unserializable tool result]';
  }
}

/** Accumulate one model turn's token usage into the run's aggregate (fields are additive, absent = 0). */
function addUsage(total: Usage, turn: Usage | undefined): void {
  if (!turn) return;
  if (turn.inputTokens !== undefined) total.inputTokens = (total.inputTokens ?? 0) + turn.inputTokens;
  if (turn.outputTokens !== undefined) total.outputTokens = (total.outputTokens ?? 0) + turn.outputTokens;
  if (turn.totalTokens !== undefined) total.totalTokens = (total.totalTokens ?? 0) + turn.totalTokens;
}

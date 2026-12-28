import { isDeepStrictEqual } from 'node:util';

import { Error as DbosErrors } from '@dbos-inc/dbos-sdk';

import { errorMessage } from '../common/error-message';
import type { RuntimeRunStatus, RuntimeStepKind } from '../database/entities/runtime-run.entity';
import {
  isRunLimitReached,
  RUN_ACTIVE_SECONDS,
  RUN_LOOP_ROUNDS,
  RUN_STEPS,
  type RunLimits,
} from '../entitlements/run-limits';
import { DeterminismError } from '../providers/durable-step';
import type {
  ManagedIntegrationProvider,
  RunActionInput,
  RunActionResult,
} from '../providers/managed-integration-provider';
import type { AgentModelPort, ModelCallRequest, ModelTurn } from '../runtime/agent';
import { DagInterpreter } from '../runtime/dag-interpreter';
import type { DagNode, DagPlan } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { goOnWith } from '../run-again/going-on';
import {
  changedPlan,
  fuzzValue,
  seeded,
  type FuzzActionProps,
  type FuzzPlan,
} from '../runtime/random-dag-plan.testkit';
import { MODEL_TURN, type RecordedOp, type RecordedStep } from '../runtime/recovery-exposure';
import type { AfterFailedTry, FailedTries, RunRecorder } from '../runtime/run-recorder.service';
import type { SubWorkflowContext, SubWorkflowRunner } from '../runtime/sub-workflow-runner';
import type { TakenOver } from '../runtime/taken-over';
import { havingSent, type Sent } from '../runtime/what-was-sent';
import { DEFAULT_STEP_OUTPUT_MAX_BYTES } from '../runtime/step-output-cap';
import { isTimerWait } from '../runtime/timer-wait';
import { RowGatedDurableStep } from './dbos-durable-step';
import type { SequencedOps } from './run-sequencer';
import type { RecordedRun } from './recorded-run';
import { isOfAgent, nodeIdIn, type WalkedRun, walkRun } from './run-walk';
import { SequencedDurableStep } from './sequenced-durable-step';
import {
  RECV,
  SLEEP,
  SimDbFault,
  SimDbosDurableStep,
  SimExecution,
  SimWorkflow,
  VirtualClock,
  simOps,
  type FaultSlot,
  type OpRow,
  type RowlessSlot,
} from './sim-dbos.testkit';

/**
 * What runs the plan: the interpreter as `orchestr.runPlan` runs it; as `orchestr.runPlan.v2` runs it, over the
 * sequencer; the same over today's shared sub-workflow budget, which shows what the recorded budget adds; or the v2
 * options over plain lanes with no turn, which shows what the sequencer adds. `sequenced-by-turn` is `sequenced` for a
 * run from before skipped steps settled first.
 */
export type Engine =
  'legacy' | 'sequenced' | 'sequenced-shared' | 'sequenced-limited' | 'sequenced-by-turn' | 'unsequenced';

/** The errors a lane engine treats as fatal: raised outside step bodies, tested on the live throw. */
export function isFuzzFatal(error: unknown): boolean {
  return (
    error instanceof DeterminismError ||
    error instanceof DbosErrors.DBOSWorkflowCancelledError ||
    error instanceof DbosErrors.DBOSUnexpectedStepError
  );
}

/**
 * Test support, not in the production bundle: runs a fuzz plan durably over SimDBOS, kills it part-way, replays it on
 * different latencies, and reports every way the replay went wrong — the ones DBOS raises and the ones it lets through.
 */

/** Everything one crash-and-replay of a plan got wrong, by kind. */
export interface ReplayVerdict {
  /** The ops of the uninterrupted run, each by the place it took. */
  ops: string[];
  /** The uninterrupted run reached its end, completed or failed; one left hanging is a harness fault. */
  firstSettled: boolean;
  /** Op-log audit violations of the uninterrupted run. */
  firstAudit: string[];
  /** Op-log audit violations of the replay, when it reached its end. */
  replayAudit: string[];
  /** `DBOSUnexpectedStepError`s raised during the replay. */
  loud: number;
  /** Replayed sleep and recv slots handed to a caller that did not record them. */
  silent: number;
  /** Steps recorded once and then executed again. */
  reruns: number;
  /** Waits whose payload was meant for another wait. */
  misdelivered: number;
  /** A run that ended successfully although a step threw a fatal failure in it — in the first run or the replay. */
  fatalLost: boolean;
  /** The replay stopped making progress with nothing left to wake it. */
  stuck: boolean;
  /** Sub-workflow calls an agent was refused because the run's budget ran out. */
  budgetRefusals: number;
  /** Ops still in flight when a run ended, across the uninterrupted run and the replay; audited once they land. */
  inFlightAtEnd: number;
  /** The same, counting only runs that did not end on a fatal error, which ends a run without waiting for its ops. */
  inFlightAtHealthyEnd: number;
  /** Runs, of the uninterrupted one and the replay, that ended on a {@link DeterminismError}. */
  diverged: number;
  /** Steps whose recorded output names another step: a result handed to the wrong lane. */
  wrongLane: number;
  /** Steps the killed execution finished with an output that its replay finished with another. */
  drifted: number;
  /** Waits answered in time that finished as if nobody had answered. */
  answeredNull: number;
  /** What the killed execution had committed when it died: its op rows, and the step rows as their writes had left them. */
  atCrash: { ops: RecordedOp[]; steps: RecordedStep[] };
  /** Step ops still in flight when a run ended: a body running, its row still to be written. */
  stepsInFlightAtEnd: number;
  /** Step writes to the run's history issued after its terminal write. */
  writesAfterEnd: number;
  /** Runs, of the uninterrupted one and the replay, that a run limit ended. */
  limitEnded: number;
  /** Whether a replay of a run that had already ended when it was killed ends as it did, at the same op or loop round. */
  sameEnd: boolean;
}

const RESTART_AFTER_MS = 500;

/** The scope every fuzz run starts from, as its workflow checkpoints it. */
export const FUZZ_SCOPE: Readonly<Record<string, unknown>> = { trigger: { items: [1, 2] } };

/** Marks each execution's scope with which it is, `first`, `crashed` or `replay`; no reference can read it. */
export const EXECUTION = Symbol('fuzz execution');

/**
 * Runs `fuzz` once to its end on `engine`, then again killed at a seeded moment, or at `crashAt` (a share of the first
 * run's length), and replayed, and judges the replay.
 */
export async function crashAndReplay(
  fuzz: FuzzPlan,
  seed: number,
  engine: Engine = 'legacy',
  crashAt?: number,
): Promise<ReplayVerdict> {
  const probe = new World(fuzz, seed, engine);
  const first = probe.start(seeded(seed * 7 + 1), 'first');
  await probe.clock.drive(() => first.settled);
  const firstEnd = probe.clock.now();
  const firstInFlight = first.execution.inFlight;
  const firstSteps = first.execution.stepsInFlight;
  const firstHealthy = !isFuzzFatal(first.error);
  await probe.clock.drive();
  const firstAudit = first.settled ? audit(fuzz.plan, probe.wf.rows, first.execution, engine) : [];

  const world = new World(fuzz, seed, engine);
  const killAt = Math.floor((crashAt ?? seeded(seed * 7 + 3)()) * Math.max(1, firstEnd));
  const crashed = world.start(seeded(seed * 7 + 1), 'crashed');
  let replay: Execution | undefined;
  let atCrash: ReplayVerdict['atCrash'] = { steps: [], ops: [] };
  let endedAtCrash: Execution | null = null;
  world.clock.at(killAt, () => {
    endedAtCrash = crashed.settled ? { ...crashed } : null;
    atCrash = {
      steps: [...world.recorder.rows.values()],
      ops: [...world.wf.rows.values()].sort((a, b) => a.id - b.id).map(recordedOp),
    };
    crashed.execution.crash();
    world.clock.at(world.clock.now() + RESTART_AFTER_MS, () => {
      replay = world.start(seeded(seed * 7 + 4), 'replay');
    });
  });
  await world.clock.drive(() => replay?.settled === true);
  const replayInFlight = replay?.settled ? replay.execution.inFlight : 0;
  const replaySteps = replay?.settled ? replay.execution.stepsInFlight : 0;
  const replayHealthy = !isFuzzFatal(replay?.error);
  await world.clock.drive();
  const replayAudit = replay?.settled ? audit(fuzz.plan, world.wf.rows, replay.execution, engine) : [];
  return {
    ops: [...probe.wf.rows.values()].map(({ id, name }) => `${id} ${name}`).sort(),
    firstSettled: first.settled,
    firstAudit,
    replayAudit,
    loud: world.wf.stats.loud,
    silent: world.wf.stats.silent.length,
    reruns: world.wf.stats.reruns.length,
    misdelivered: world.recorder.misdelivered.size,
    fatalLost:
      (first.completed && probe.fatalRaised > 0) ||
      (replay?.completed === true && (world.fatalRaised > 0 || world.wf.stats.loud > 0)),
    stuck: replay?.settled !== true,
    budgetRefusals: world.recorder.budgetRefusals,
    inFlightAtEnd: firstInFlight + replayInFlight,
    inFlightAtHealthyEnd: (firstHealthy ? firstInFlight : 0) + (replayHealthy ? replayInFlight : 0),
    diverged: [first.error, replay?.error].filter((error) => error instanceof DeterminismError).length,
    wrongLane: probe.recorder.wrongLane.size + world.recorder.wrongLane.size,
    drifted: drifted(world.recorder.finished),
    answeredNull: probe.recorder.answeredNull.size + world.recorder.answeredNull.size,
    atCrash,
    stepsInFlightAtEnd: firstSteps + replaySteps,
    writesAfterEnd: probe.recorder.writesAfterEnd + world.recorder.writesAfterEnd,
    limitEnded: [first.error, replay?.error].filter(isRunLimitReached).length,
    sameEnd: endedTheSame(endedAtCrash, replay),
  };
}

// A whole recorded history replays to the end it had: a limit's refusal at the same op, or at the same loop round.
function endedTheSame(ended: Execution | null, replay: Execution | undefined): boolean {
  if (!ended) return true;
  return (
    replay?.settled === true &&
    replay.completed === ended.completed &&
    errorMessage(replay.error) === errorMessage(ended.error)
  );
}

// The small limits a `sequenced-limited` run of `seed` is admitted under, so that runs reach them often.
function fuzzLimits(seed: number): RunLimits {
  return { [RUN_STEPS]: 2 + (seed % 9), [RUN_LOOP_ROUNDS]: 1 + (seed % 4), [RUN_ACTIVE_SECONDS]: null };
}

function recordedOp(row: OpRow): RecordedOp {
  const op: RecordedOp = { name: row.name, output: row.output, failed: row.error !== undefined };
  if (!MODEL_TURN.test(row.name)) return op;
  const turn = row.error ? { toolCalls: [] } : (row.output as ModelTurn);
  return { ...op, toolCalls: turn.toolCalls.map(({ id, name }) => ({ id, name })) };
}

function drifted([killed, replay]: Array<Map<string, unknown>>): number {
  if (!killed || !replay) return 0;
  return [...killed].filter(([key, output]) => replay.has(key) && !isDeepStrictEqual(replay.get(key), output))
    .length;
}

interface Execution {
  execution: SimExecution;
  settled: boolean;
  completed: boolean;
  error?: unknown;
}

/** Cancels a sequenced run at a seeded moment and says how long it took to end, and how. */
export async function cancelDuring(
  fuzz: FuzzPlan,
  seed: number,
): Promise<{ latencyMs: number; cancelled: boolean; how: string } | null> {
  const probe = new World(fuzz, seed, 'sequenced');
  const first = probe.start(seeded(seed * 7 + 1), 'first');
  await probe.clock.drive(() => first.settled);
  const end = probe.clock.now();
  if (end === 0) return null;
  const world = new World(fuzz, seed, 'sequenced');
  const cancelAt = Math.floor(seeded(seed * 7 + 6)() * end);
  const run = world.start(seeded(seed * 7 + 1), 'first');
  world.clock.at(cancelAt, () => {
    world.wf.cancelled = true;
  });
  await world.clock.drive(() => run.settled);
  if (!run.settled) return { latencyMs: Infinity, cancelled: false, how: 'hanging' };
  const cancelled = run.error instanceof DbosErrors.DBOSWorkflowCancelledError;
  const how = run.completed ? 'completed' : run.error instanceof Error ? run.error.name : String(run.error);
  return { latencyMs: world.clock.now() - cancelAt, cancelled, how };
}

/** Runs `fuzz` with one database write refused at a seeded point; `absorbed` when that refusal did not end the run. */
export async function faultDuring(
  fuzz: FuzzPlan,
  seed: number,
  engine: Engine,
): Promise<{ injected: boolean; absorbed: boolean }> {
  let writes = 0;
  const probe = new World(fuzz, seed, engine);
  const first = probe.start(seeded(seed * 7 + 1), 'first', () => {
    writes += 1;
    return false;
  });
  await probe.clock.drive(() => first.settled);
  const at = 1 + Math.floor(seeded(seed * 7 + 8)() * writes);
  let seen = 0;
  let fatalBefore = 0;
  const world = new World(fuzz, seed, engine);
  const run = world.start(seeded(seed * 7 + 1), 'first', () => {
    if (++seen !== at) return false;
    fatalBefore = world.fatalRaised;
    return true;
  });
  await world.clock.drive(() => run.settled);
  const injected = writes > 0 && seen >= at;
  // A run already unwinding on a fatal error ends on that, as every fatal error wins: it never went past the fault.
  const unwinding = fatalBefore > 0 && world.fatalRaised === fatalBefore && run.error !== undefined;
  return { injected, absorbed: injected && !(run.error instanceof SimDbFault) && !unwinding };
}

/** What went wrong as a run that failed was gone on from until it ended well; empty where nothing did. */
export async function goOnUntilDone(
  fuzz: FuzzPlan,
  seed: number,
  /** Whether the first run is cancelled at a seeded moment, each later one killed at one and replayed, and the plan changed from run to run, or once, to the one given; and whether the first is from before skipped steps settled first. */
  {
    cancels = false,
    crashes = false,
    changes = false,
    byTurn = false,
  }: { cancels?: boolean; crashes?: boolean; changes?: boolean | DagPlan; byTurn?: boolean } = {},
): Promise<{ wrong: string[]; runs: number; takenOver: number; plans: number; completed: boolean }> {
  const wrong: string[] = [];
  const succeeded = new Set<string>();
  const outputs = new Map<string, unknown>();
  const failures = new Map<string, unknown>();
  const unanswered = new UnansweredRequests();
  const change = seeded(seed * 7 + 5);
  let { plan } = fuzz;
  let plans = 1;
  let takenOver: TakenOver | undefined;
  let taken = 0;
  // Each run fails less often than the one before it, and the last not at all.
  const failing = [1, 0.5, 0];
  for (let runs = 1; ; runs++) {
    const last = runs === failing.length;
    const fatal = last ? new Set<string>() : fuzz.fatal;
    const engine = byTurn && runs === 1 ? 'sequenced-by-turn' : 'sequenced';
    const world = new World({ ...fuzz, plan, fatal }, seed, engine, {
      ...{ run: runs, takenOver, failing: failing[runs - 1] },
    });
    let run = world.start(seeded(seed * 7 + runs), 'first');
    const moment = Math.floor(seeded(seed * 7 + 6 * runs)() * 3_000);
    if (cancels && runs === 1) {
      world.clock.at(moment, () => {
        if (!run.settled) world.wf.cancelled = true;
      });
    } else if (crashes && runs > 1) {
      world.clock.at(moment, () => {
        if (run.settled) return;
        run.execution.crash();
        run = world.start(seeded(seed * 7 + 4), 'replay');
      });
    }
    await world.clock.drive();
    if (!run.settled) wrong.push(`run ${runs} hangs`);
    const done = world.provider.succeeded.map(stepKeyOf);
    const again = done.filter((key) => succeeded.has(key));
    wrong.push(...again.map((key) => `${key} succeeded twice`));
    done.forEach((key) => succeeded.add(key));
    // What was under way as the service went down may have worked, whatever came of it.
    wrong.push(...unanswered.sentAnew(world.provider.asked, crashes && runs > 1));
    for (const [key, output] of finishedIn(world)) {
      if (outputs.has(key) && !isDeepStrictEqual(outputs.get(key), output)) wrong.push(`${key} changed`);
      outputs.set(key, output);
    }
    for (const [key, failure] of world.recorder.continued.at(-1)!) {
      if (failures.has(key) && !isDeepStrictEqual(failures.get(key), failure))
        wrong.push(`${key} failed otherwise`);
      failures.set(key, failure);
    }
    if (takenOver) wrong.push(...redone(takenOver, world));
    // An error lane ends its run as it is over, which a run that takes it over does sooner.
    const hasLane = fuzz.features.has('error-lane') || fuzz.features.has('lane-then-fatal');
    // Nor does one get to what is done behind a step that was put before it since, and fails.
    const strays = [...world.recorder.continued.at(-1)!.keys()].some((key) => !takenOver?.steps[key]?.failed);
    const isWhole = takenOver && run.completed && !hasLane && !(changes && strays);
    const missing = isWhole ? lost(outputs, world) : [];
    wrong.push(...missing.map((key) => `${key} is lost`));
    if (run.completed || !run.settled || last) {
      // Nothing fails by itself any more; a step may still read one whose failure an earlier run went on from.
      if (last && /^failure in/.test(errorMessage(run.error ?? ''))) wrong.push('the last run failed');
      return { wrong, runs, takenOver: taken, plans, completed: run.completed };
    }
    const cancelled = run.error instanceof DbosErrors.DBOSWorkflowCancelledError;
    const walked = await walkRun(world.recorded(cancelled), DEFAULT_STEP_OUTPUT_MAX_BYTES);
    if (!walked) {
      wrong.push(`the walk after run ${runs} proves nothing`);
      return { wrong, runs, takenOver: taken, plans, completed: run.completed };
    }
    wrong.push(...misread(walked, world, isFuzzFatal(run.error)));
    const stopped = { runId: world.wf.id, walked, newValues: new Set<string>(), nameOf: (id: string) => id };
    // Every third time the plan is the first run's again, so that a step may be gone and come back.
    const other = change() < 0.3 ? fuzz.plan : changedPlan(plan, change, `added${runs}`);
    const next = typeof changes === 'object' ? changes : other;
    const altered = settingsChanged(plan, next);
    let going = changes ? goOnWith(plan, next, stopped, altered) : goOnWith(plan, plan, stopped);
    if (!('why' in going) && changes) {
      if (next !== plan) plans += 1;
      unanswered.changed(altered.steps);
      plan = next;
    } else if ('why' in going) going = goOnWith(plan, plan, stopped);
    if ('why' in going) {
      wrong.push(`${going.step} is in the way of the plan the run had`);
      return { wrong, runs, takenOver: taken, plans, completed: run.completed };
    }
    unanswered.unknown(going.takenOver.begun);
    const { askedAgain } = going;
    if (takenOver) wrong.push(...forgotten(takenOver, going.takenOver, new Set(askedAgain)));
    for (const key of outputs.keys()) if (askedAgain.includes(nodeIdIn(key))) outputs.delete(key);
    takenOver = going.takenOver;
    taken = Object.keys(takenOver.steps).length;
  }
}

/** A request's key without the run that sent it first. */
const stepKeyOf = (key: string): string => key.slice(key.indexOf(':') + 1);

// What a run did for a step that was over before it began, or made of it.
function redone({ steps }: TakenOver, { wf, plan, recorder }: World): string[] {
  const ops = [...wf.rows.values()].map(({ name }) => name);
  const [finished, continued] = [recorder.finished.at(-1)!, recorder.continued.at(-1)!];
  return Object.entries(steps).flatMap(([key, { failed }]) => {
    const op = `step|${plan.id}:${key}`;
    return [
      ...ops.filter((name) => name === op || isOfAgent(name, op)).map((name) => `${name} once more`),
      ...(failed && finished.has(key) ? [`${key} had failed, and is done now`] : []),
      ...(!failed && continued.has(key) ? [`${key} was done, and has failed now`] : []),
    ];
  });
}

/** The steps whose own settings differ between two plans. */
function settingsChanged(before: DagPlan, now: DagPlan): { steps: Set<string>; wires: [] } {
  const settings = (plan: DagPlan, into = new Map<string, unknown>()): Map<string, unknown> => {
    for (const node of plan.nodes) {
      into.set(node.id, { ...node, guards: null, body: null, branches: null, onErrorBranch: null });
      for (const child of childPlans(node)) settings(child, into);
    }
    return into;
  };
  const [then, since] = [settings(before), settings(now)];
  const changed = [...since].filter(([id, now]) => then.has(id) && !isDeepStrictEqual(then.get(id), now));
  return { steps: new Set(changed.map(([id]) => id)), wires: [] };
}

// What an earlier run handed on that the next one no longer does.
function forgotten(before: TakenOver, after: TakenOver, askedAgain: ReadonlySet<string>): string[] {
  const kept = <T>(steps: Record<string, T>): Array<[string, T]> =>
    Object.entries(steps).filter(([key]) => !askedAgain.has(nodeIdIn(key)));
  const lost = kept(before.steps).filter(([key, step]) => !isDeepStrictEqual(after.steps[key], step));
  const unsure = kept(before.begun).filter(([key, { sent }]) => {
    const [step, begun] = [after.steps[key], after.begun[key]];
    if (!step && !begun) return true;
    // What may have worked once may have worked for good, unless the step is done since.
    return (
      sent === null &&
      (begun ? begun.sent !== null : step!.failed !== undefined && step!.failed.sent !== null)
    );
  });
  return [
    ...lost.map(([key]) => `${key} was over, and is no longer`),
    ...unsure.map(([key]) => `${key} had begun, and that is forgotten`),
  ];
}

/** Follows which steps had no answer in any run, as only they send the same request again. */
class UnansweredRequests {
  private readonly first = new Map<string, string>();
  private readonly settled = new Set<string>();

  /** Those of one run's requests that went out under another key than the first that got no answer. */
  sentAnew(asked: ReadonlyArray<{ key: string; came?: Sent }>, cutShort: boolean): string[] {
    const wrong: string[] = [];
    for (const { key, came } of asked) {
      const step = stepKeyOf(key);
      if (this.settled.has(step)) continue;
      const first = this.first.get(step);
      if (first !== undefined && first !== key) wrong.push(`${step} got no answer, and went out as another`);
      if (cutShort || (came !== 'unanswered' && came !== 'nothing')) this.settled.add(step);
      else if (came === 'unanswered') this.first.set(step, first ?? key);
    }
    return wrong;
  }

  /** Those of steps whose settings are others now: they ask for something else. */
  changed(steps: ReadonlySet<string>): void {
    for (const key of this.first.keys()) if (steps.has(nodeIdIn(key))) this.settled.add(key);
  }

  /** Those of which nobody knows whether they worked, one a cancel cut off among them. */
  unknown(begun: TakenOver['begun']): void {
    for (const [key, { sent }] of Object.entries(begun)) if (sent === null) this.settled.add(key);
  }
}

// A step that finished in an earlier run and in none after it.
const lost = (outputs: ReadonlyMap<string, unknown>, world: World): string[] => {
  const drawn = JSON.stringify(world.plan);
  return [...outputs.keys()].filter(
    (key) => !world.recorder.rows.has(key) && drawn.includes(`"id":"${nodeIdIn(key)}"`),
  );
};

// Where the walk says something else of the run's steps than its history does.
function misread(walked: WalkedRun, world: World, cutShort: boolean): string[] {
  const finished = finishedIn(world);
  const met = [...walked.steps].filter(([key]) => world.recorder.rows.has(key));
  const done = met.filter(([, step]) => step.state === 'done').map(([key]) => key);
  const unseen = [...finished.keys()].filter((key) => !done.includes(key));
  // What cuts a run short may come between a step's op and its history.
  const early = cutShort ? [] : done.filter((key) => !finished.has(key));
  // What a step's own ops say of its failure, they say in full.
  const twice = met.filter(([key, { said }]) => said !== undefined && Object.hasOwn(walked.ops, key));
  return [
    ...unseen.map((key) => `${key} is done, unseen`),
    ...early.map((key) => `${key} isn't done`),
    ...twice.map(([key]) => `${key} failed in words of its own, and in its op's`),
  ];
}

// Every step of its last execution that finished, but for a router, which has a row only where its condition read nothing.
function finishedIn({ recorder }: World): Map<string, unknown> {
  const router = (key: string): boolean => ['if', 'switch'].includes(recorder.rows.get(key)?.kind ?? '');
  return new Map([...recorder.finished.at(-1)!].filter(([key]) => !router(key)));
}

/** One durable workflow and the outside world its plan talks to, on one virtual clock. */
class World {
  readonly clock = new VirtualClock();
  readonly wf: SimWorkflow;
  readonly provider: FuzzProvider;
  readonly recorder: FuzzRecorder;
  fatalRaised = 0;
  private readonly model: FuzzModel;
  private readonly runner: FuzzRunner;

  constructor(
    private readonly fuzz: FuzzPlan,
    private readonly seed: number,
    private readonly engine: Engine,
    /** Which run after which this is, what it takes over, and how often an action that fails by its props fails in this world. */
    private readonly onward: { run?: number; takenOver?: TakenOver; failing?: number } = {},
  ) {
    this.wf = new SimWorkflow(['fuzz', seed, onward.run].filter(Boolean).join('-'), this.clock);
    const latency = seeded(seed * 7 + 2);
    this.provider = new FuzzProvider(this.clock, onward.failing);
    this.model = new FuzzModel(this.clock, latency);
    this.recorder = new FuzzRecorder(
      this.clock,
      latency,
      seeded(seed * 7 + 5),
      (topic, payload, key) => this.wf.send(payload, topic, key),
      fuzz.budget,
    );
    this.runner = new FuzzRunner(this.clock, latency, (root, key) =>
      this.recorder.chargeSubWorkflowCall(root, key, fuzz.budget),
    );
  }

  get plan(): DagPlan {
    return this.fuzz.plan;
  }

  private get skippedStepsFirst(): boolean {
    return this.engine !== 'legacy' && this.engine !== 'sequenced-by-turn';
  }

  start(
    dbLatency: () => number,
    label: 'first' | 'crashed' | 'replay',
    refuses?: (slot: FaultSlot) => boolean,
  ): Execution {
    this.recorder.nextExecution();
    const execution = new SimExecution(this.wf, () => 1 + Math.floor(dbLatency() * 30), refuses);
    const run: Execution = { execution, settled: false, completed: false };
    this.execute(execution, label).then(
      () => {
        run.completed = true;
        run.settled = true;
      },
      (error: unknown) => {
        run.error = error;
        run.settled = true;
      },
    );
    return run;
  }

  /** The run as DBOS keeps it once it has ended. */
  recorded(cancelled: boolean): RecordedRun {
    const ops = [...this.wf.rows.values()].map(({ id, name, output, error }) => ({
      functionID: id,
      name,
      output,
      error: error ? Object.assign(new Error(error.message), error) : null,
    }));
    const { plan, pins } = this.fuzz;
    const args = {
      ...{ plan, pins, externalUserId: 'fuzz', runId: this.wf.id, initialScope: { ...FUZZ_SCOPE } },
      takenOver: this.onward.takenOver,
      ...(this.skippedStepsFirst ? { skippedStepsFirst: true } : {}),
    };
    return { args, ops, cancelled };
  }

  private execute(execution: SimExecution, label: string): Promise<unknown> {
    const raised = (): void => {
      this.fatalRaised += 1;
    };
    const plain = this.engine === 'legacy' || this.engine === 'unsequenced';
    const substrate = plain
      ? new FatalAtLookup(execution, this.clock, this.fuzz.fatal, raised)
      : new SimSequencedStep(fatalAtLookupOps(execution, this.clock, this.fuzz.fatal, raised), this.clock);
    const interpreter = new DagInterpreter(this.provider, undefined, undefined, undefined, this.model);
    interpreter.setSubWorkflowRunner(this.runner);
    return interpreter.run(this.fuzz.plan, {
      externalUserId: 'fuzz',
      durable: new RowGatedDurableStep(substrate, () => this.recorder.runStatus()),
      runId: this.wf.id,
      recorder: this.recorder,
      pins: this.fuzz.pins,
      initialScope: { ...FUZZ_SCOPE, [EXECUTION]: label },
      subWorkflowBudget: { remaining: this.fuzz.budget },
      everyWaitByStep: this.engine !== 'legacy',
      budgetCharged: this.engine !== 'legacy' && this.engine !== 'sequenced-shared',
      ownErrorLanePaths: this.engine !== 'legacy',
      skippedStepsFirst: this.skippedStepsFirst,
      limits: this.engine === 'sequenced-limited' ? fuzzLimits(this.seed) : null,
      takenOver: this.onward.takenOver,
    });
  }
}

const isFatalStep = (fatal: ReadonlySet<string>, name: string): boolean =>
  fatal.has(/[:/]([^:/]+)$/.exec(name)?.[1] ?? '');

const fatalAtLookup = (name: string): Error =>
  new DbosErrors.DBOSUnexpectedStepError(name, -1, name, 'a fatal fuzz step');

/** Today's substrate, raising a fatal error at a `fatal` action's step lookup, before the body, as DBOS raises them. */
class FatalAtLookup extends SimDbosDurableStep {
  constructor(
    execution: SimExecution,
    clock: VirtualClock,
    private readonly fatal: ReadonlySet<string>,
    private readonly raised: () => void,
  ) {
    super(execution, clock);
  }

  override run<T>(name: string, fn: () => Promise<T>): Promise<T> {
    if (!isFatalStep(this.fatal, name)) return super.run(name, fn);
    this.raised();
    return this.execution.failStepAtLookup(name, fatalAtLookup(name));
  }
}

// The model's ops for the sequenced engine, a `fatal` action's step failing at its lookup as DBOS fails it.
function fatalAtLookupOps(
  execution: SimExecution,
  clock: VirtualClock,
  fatal: ReadonlySet<string>,
  raised: () => void,
): SequencedOps {
  const ops = simOps(execution, clock);
  return {
    ...ops,
    runStep: (fn, name) => {
      if (!isFatalStep(fatal, name)) return ops.runStep(fn, name);
      raised();
      return execution.failStepAtLookup(name, fatalAtLookup(name));
    },
  };
}

/** The sequenced engine's substrate over the model, waiting inside a step on the model's clock. */
class SimSequencedStep extends SequencedDurableStep {
  constructor(
    ops: SequencedOps,
    private readonly clock: VirtualClock,
  ) {
    super(ops);
  }

  override waitInStep(ms: number): Promise<void> {
    return this.clock.sleep(ms);
  }
}

/** Actions answer after their own latency, carrying the step that asked; failures follow their props. */
class FuzzProvider implements ManagedIntegrationProvider {
  readonly key = 'fuzz';
  /** The keys of the calls that succeeded, once each time. */
  readonly succeeded: string[] = [];
  /** The key of every call but an agent's, and what is known of what it sent where it failed. */
  readonly asked: Array<{ key: string; came?: Sent }> = [];
  private readonly attempts = new Map<string, number>();

  constructor(
    private readonly clock: VirtualClock,
    private readonly failing = 1,
  ) {}

  async runAction(input: RunActionInput): Promise<RunActionResult> {
    const props = input.props as unknown as FuzzActionProps;
    const key = input.idempotencyKey ?? '';
    const attempt = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, attempt);
    await this.clock.sleep(props.latencyMs);
    const fails = props.behaviour === 'fails' || (props.behaviour === 'fails-once' && attempt === 1);
    const chance = seeded([...key].reduce((sum, c) => sum * 31 + c.charCodeAt(0), 7));
    const asked: { key: string; came?: Sent } = { key };
    if (!key.includes(':tool:')) this.asked.push(asked);
    if (fails && chance() < this.failing) {
      asked.came = ([undefined, 'nothing', 'refused', 'unanswered', 'unanswered'] as const)[
        Math.floor(chance() * 5)
      ];
      throw havingSent(new Error(`failure in ${key}`), asked.came);
    }
    this.succeeded.push(key);
    return { output: { from: key, ...(props.yields ? { v: fuzzValue(props.yields) } : {}) } };
  }

  enableTrigger(): Promise<void> {
    return Promise.resolve();
  }

  pollTrigger(): Promise<{ events: never[]; more: boolean }> {
    return Promise.resolve({ events: [], more: false });
  }

  disableTrigger(): Promise<void> {
    return Promise.resolve();
  }
}

/** Plays the script in the agent's system prompt: `rounds` rounds of `calls` tool calls, then a final answer. */
class FuzzModel implements AgentModelPort {
  constructor(
    private readonly clock: VirtualClock,
    private readonly latency: () => number,
  ) {}

  async call(req: ModelCallRequest): Promise<ModelTurn> {
    await this.clock.sleep(1 + Math.floor(this.latency() * 200));
    const node = /node=(\S+)/.exec(req.system)?.[1] ?? '';
    const [, rounds = 0, calls = 0] = /rounds=(\d+) calls=(\d+)/.exec(req.system)?.map(Number) ?? [];
    const round = req.messages.filter((m) => m.role === 'assistant').length;
    const text = `${node}#${round}`;
    if (round >= rounds || req.tools.length === 0) return { text, toolCalls: [] };
    return {
      text,
      toolCalls: Array.from({ length: calls }, (_, k) => ({
        id: `r${round}c${k}`,
        name: req.tools[(round + k) % req.tools.length]!.name,
        input: {},
      })),
    };
  }

  askAgainIn(): null {
    return null;
  }
}

class FuzzRunner implements SubWorkflowRunner {
  constructor(
    private readonly clock: VirtualClock,
    private readonly latency: () => number,
    private readonly charge: (root: string, callKey: string) => Promise<boolean>,
  ) {}

  async run(_call: unknown, ctx: SubWorkflowContext): Promise<unknown> {
    await this.clock.sleep(1 + Math.floor(this.latency() * 300));
    // The child's own sub-workflow calls, as a real child run makes them: charged to its tree, or spent from the counter.
    const calls = [...ctx.callKey].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 3;
    for (let k = 0; k < calls; k++) {
      if (ctx.budgetCharged) await this.charge(ctx.rootRunId, `${ctx.callKey}/${k}`);
      else if (ctx.budget.remaining > 0) ctx.budget.remaining -= 1;
    }
    return { child: ctx.callKey };
  }
}

/** Run history with write latency, answering most waits it sees park with a payload naming that wait. */
class FuzzRecorder implements RunRecorder {
  readonly misdelivered = new Set<string>();
  readonly wrongLane = new Set<string>();
  readonly answeredNull = new Set<string>();
  readonly finished: Array<Map<string, unknown>> = [];
  /** What each step failed with that the run went on from, by execution. */
  readonly continued: Array<Map<string, unknown>> = [];
  /** The step rows written so far, by step key. */
  readonly rows = new Map<string, RecordedStep>();
  private readonly startedAt = new Map<string, number>();
  private readonly failed = new Map<string, FailedTries>();
  budgetRefusals = 0;
  /** Step writes issued once the run's terminal write was. */
  writesAfterEnd = 0;
  private ended = false;
  private readonly kinds = new Map<string, RuntimeStepKind>();
  private readonly answered = new Set<string>();
  private readonly decidedInTime = new Set<string>();

  /** Each sub-workflow call charged to the run tree, and whether it was allowed: the charges table, which a crash keeps. */
  private readonly charges = new Map<string, boolean>();

  constructor(
    private readonly clock: VirtualClock,
    private readonly latency: () => number,
    private readonly decide: () => number,
    private readonly send: (topic: string, payload: unknown, key: string) => void,
    private readonly cap: number,
  ) {}

  /** The steps charged to the run tree: its root row's count, which a crash keeps. */
  stepsUsed = 0;

  async chargeRunStep(_root: string, maxSteps: number | null): Promise<'steps' | null> {
    await this.write();
    if (maxSteps !== null && this.stepsUsed >= maxSteps) return 'steps';
    this.stepsUsed += 1;
    return null;
  }

  // Its limits keep no time, so a wait ending moves no clock.
  runTreeResuming(): Promise<void> {
    return Promise.resolve();
  }

  // A fuzz child's calls are keyed by its call, so a child that runs again repeats them: there is nothing to forget.
  forgetSubWorkflowCharges(): Promise<void> {
    return Promise.resolve();
  }

  // The fuzz caps a tree at its plan's own small budget, so that calls are refused often.
  async chargeSubWorkflowCall(_root: string, callKey: string, max: number): Promise<boolean> {
    await this.write();
    if (!this.charges.has(callKey)) {
      const allowed = [...this.charges.values()].filter(Boolean).length;
      this.charges.set(callKey, allowed < Math.min(max, this.cap));
    }
    return this.charges.get(callKey)!;
  }

  private write(): Promise<void> {
    return this.clock.sleep(1 + Math.floor(this.latency() * 40));
  }

  private stepWrite(): Promise<void> {
    if (this.ended) this.writesAfterEnd += 1;
    return this.write();
  }

  private endWrite(): Promise<void> {
    this.ended = true;
    return this.write();
  }

  runStarted(): Promise<void> {
    return this.write();
  }

  async stepStarted(
    _runId: string,
    stepKey: string,
    _nodeId: string,
    kind: RuntimeStepKind,
    pinned = false,
  ): Promise<boolean> {
    this.kinds.set(stepKey, kind);
    await this.stepWrite();
    const first = !this.rows.has(stepKey);
    this.rows.set(stepKey, { stepKey, kind, pinned });
    if (!this.startedAt.has(stepKey)) this.startedAt.set(stepKey, this.clock.now());
    return first;
  }

  /** Starts a new execution's record of what each step finished with. */
  nextExecution(): void {
    this.finished.push(new Map());
    this.continued.push(new Map());
    this.ended = false;
  }

  async stepFinished(runId: string, stepKey: string, output: unknown, error: string | null): Promise<void> {
    await this.stepWrite();
    // A step a failed run aborted was never recorded, so its replay is free to finish it otherwise.
    if (error === null) this.finished.at(-1)?.set(stepKey, structuredClone(output));
    const kind = this.kinds.get(stepKey);
    if (kind === 'waitForEvent' && output !== null && (output as { for?: string }).for !== stepKey) {
      this.misdelivered.add(stepKey);
    }
    if (kind === 'waitForEvent' && output === null && error === null && this.decidedInTime.has(stepKey)) {
      this.answeredNull.add(stepKey);
    }
    if (namesAnotherStep(output, stepKey, runId)) this.wrongLane.add(stepKey);
    if (kind === 'agent') this.budgetRefusals += refusals(output);
  }

  async stepWaiting(
    _runId: string,
    stepKey: string,
    topic: string,
    durationMs: number,
    deliveryTopic?: string | null,
  ): Promise<Date> {
    await this.stepWrite();
    if (!isTimerWait(topic) && !this.answered.has(stepKey)) {
      this.answered.add(stepKey);
      if (this.decide() < 0.75) {
        const at = this.clock.now() + 10 + Math.floor(this.decide() * 3_000);
        this.clock.at(at, () => this.send(deliveryTopic ?? topic, { for: stepKey }, stepKey));
        // The receive began a few writes before this park was written, so its deadline is a little earlier.
        if (at < this.clock.now() + durationMs - 500) this.decidedInTime.add(stepKey);
      }
    }
    // Anchored on the step row's first start, which a replay's upsert keeps, as the real recorder answers.
    return new Date((this.startedAt.get(stepKey) ?? this.clock.now()) + durationMs);
  }

  stepResumed(): Promise<void> {
    return this.stepWrite();
  }

  async stepContinued(_runId: string, stepKey: string, captured: unknown): Promise<void> {
    await this.stepWrite();
    this.continued.at(-1)?.set(stepKey, structuredClone(captured));
  }

  /** The step the run's row says answered for it, which a crash keeps. */
  answeredBy: string | null = null;

  async runAnswered(_run: string, stepKey: string): Promise<string | null> {
    await this.stepWrite();
    this.answeredBy ??= stepKey;
    return this.answeredBy;
  }

  stepAttempts(): Promise<void> {
    return this.stepWrite();
  }

  async stepTryFailed(_runId: string, stepKey: string, tries: number, then: AfterFailedTry): Promise<void> {
    await this.stepWrite();
    this.failed.set(stepKey, { tries, waitMs: 0, error: 'error' in then ? then.error : null });
  }

  failedTries(_runId: string, stepKey: string): Promise<FailedTries | null> {
    return Promise.resolve(this.failed.get(stepKey) ?? null);
  }

  stepTryBegins(): Promise<void> {
    return this.stepWrite();
  }

  stepRefusal(): Promise<string | null> {
    return Promise.resolve(null);
  }

  stepMovedOn(): Promise<void> {
    return Promise.resolve();
  }

  stepInterrupted(): Promise<void> {
    return this.stepWrite();
  }

  stepWarnings(): Promise<void> {
    return this.stepWrite();
  }

  runFinished(): Promise<void> {
    return this.endWrite();
  }

  runUnwoundByCancel(): Promise<void> {
    return this.endWrite();
  }

  async isStopped(): Promise<boolean> {
    return (await this.runStatus()) === 'cancelled';
  }

  async runStatus(): Promise<RuntimeRunStatus> {
    await this.write();
    return 'running';
  }
}

// Each step an output names — an action's `from`, a child run's `child`, a decision's `for`, a model turn's text —
// must be the step itself or one of its own sub-steps.
function namesAnotherStep(output: unknown, stepKey: string, runId: string): boolean {
  const node = stepKey.slice(stepKey.lastIndexOf('/') + 1);
  const own = (key: string): boolean => key === stepKey || key.startsWith(`${stepKey}#`);
  const foreign = (field: string, value: string): boolean => {
    if (field === 'from') return !own(value.replace(`${runId}:`, ''));
    if (field === 'child' || field === 'for') return !own(value);
    return field === 'text' && /^n\d+#\d+$/.test(value) && value.split('#')[0] !== node;
  };
  const visit = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(visit);
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([field, inner]) =>
      typeof inner === 'string' ? foreign(field, inner) : visit(inner),
    );
  };
  return visit(output);
}

function refusals(agentOutput: unknown): number {
  const steps = (agentOutput as { steps?: Array<{ output?: { error?: { message?: string } } }> } | null)
    ?.steps;
  return (steps ?? []).filter((s) => /has called other workflows/.test(s.output?.error?.message ?? ''))
    .length;
}

/**
 * The op log of an execution that ran to its end: every name one the plan can issue, and every id it reserved
 * recorded, bar the slots DBOS leaves without a row; nothing recorded past what it reserved.
 */
export function audit(
  plan: DagPlan,
  rows: ReadonlyMap<number, OpRow>,
  execution: { reserved: number; rowless: readonly RowlessSlot[] },
  engine: Engine = 'legacy',
): string[] {
  const issued = stepNames(plan, engine);
  const rowless = new Set(execution.rowless.map((slot) => slot.id));
  const violations: string[] = [];
  for (const row of rows.values()) {
    if (row.name !== SLEEP && row.name !== RECV && !issued.test(row.name)) {
      violations.push(`op ${row.id} is named "${row.name}", which the plan never issues`);
    }
    if (row.id >= execution.reserved)
      violations.push(`op ${row.id} lies past the ${execution.reserved} ids reserved`);
  }
  for (let id = 0; id < execution.reserved; id++) {
    if (!rows.has(id) && !rowless.has(id)) violations.push(`op ${id} was reserved and never recorded`);
  }
  return violations;
}

function stepNames(plan: DagPlan, engine: Engine): RegExp {
  const ids = [...nodeIds(plan.nodes)].map(escapeRegExp).join('|');
  // Every engine but the legacy one runs an error lane under its source's own path.
  const segment = engine === 'legacy' ? '#\\d+|\\|\\d+' : '#\\d+|\\|\\d+|#error';
  const key = `(?:(?:${ids})(?:${segment})/)*(?:${ids})`;
  const step = `${escapeRegExp(plan.id)}:${key}(?:#\\d+:model|#final:model|#\\d+:tool:r\\d+c\\d+)?`;
  if (engine === 'legacy' || engine === 'unsequenced') return new RegExp(`^${step}$`);
  return new RegExp(`^(?:step\\|${step}|wait\\|${key}|deadline\\|${key}|sched\\|\\d+)$`);
}

function nodeIds(nodes: readonly DagNode[], into = new Set<string>()): Set<string> {
  for (const node of nodes) {
    into.add(node.id);
    if (node.kind === 'forEach' || node.kind === 'while') nodeIds(node.body.nodes, into);
    if (node.kind === 'parallel') node.branches.forEach((branch) => nodeIds(branch.nodes, into));
    if ('onErrorBranch' in node && node.onErrorBranch) nodeIds(node.onErrorBranch.nodes, into);
  }
  return into;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

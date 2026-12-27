import type { RuntimeStepKind } from '../database/entities/runtime-run.entity';
import { isRunLimitReached } from '../entitlements/run-limits';
import { DeterminismError } from '../providers/durable-step';
import type { RunFollower } from '../runtime/base-plan-interpreter';
import { DagInterpreter } from '../runtime/dag-interpreter';
import type { RunRecorder } from '../runtime/run-recorder.service';
import {
  type BegunBefore,
  delayOp,
  LoopsBegun,
  type TakenOp,
  type TakenOver,
  waitOp,
} from '../runtime/taken-over';
import { bothSent, type Sent } from '../runtime/what-was-sent';
import type { PlanWorkflowArgs } from './dbos-runtime';
import { isStepBodyFailure, type SequencedOps } from './run-sequencer';
import { SequencedDurableStep } from './sequenced-durable-step';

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

/** How far a step of the run got. */
export interface WalkedStep {
  nodeId: string;
  kind: RuntimeStepKind;
  /** `done`: it is over, and `handled` where it failed and the run went on. `spoiled`: what it did is done, and yet it failed. `open`: it failed, or was cut off. */
  state: 'done' | 'handled' | 'spoiled' | 'open';
}

/** What an ended run did, as its record proves it. */
export interface WalkedRun {
  /** Its steps by key, in the order they began. */
  steps: Map<string, WalkedStep>;
  ops: Record<string, TakenOp>;
  routes: Record<string, number>;
  loops: LoopsBegun;
  /** What is known of each step that is open. */
  begun: Record<string, BegunBefore>;
  /** What is known of what each op of this run that didn't succeed sent. */
  sent: ReadonlyMap<string, Sent | undefined>;
}

/** The end of the record: the walk can't go on, and nothing it met since is done. */
class RecordEnds extends Error {}

const RECORDED_SLEEP = 'DBOS.sleep';
const RECORDED_RECV = 'DBOS.recv';
// How many ops are answered before other work gets its turn.
const OPS_PER_TURN = 200;

/** Answers a run's ops from its record, and runs nothing: one without a record stays open until the walk can't go on. */
class RecordedOps implements SequencedOps {
  readonly done: Record<string, TakenOp> = {};
  /** What is known of what each op that didn't succeed sent. */
  readonly sent = new Map<string, Sent | undefined>();
  private readonly byId: Map<number, RecordedOp>;
  private readonly open: Array<(reason: Error) => void> = [];
  private readonly deadlines = new Map<string, number>();
  private readonly prefix: string;
  private next = 0;
  private answering = 0;
  private quiet?: NodeJS.Immediate;

  constructor(private readonly run: RecordedRun) {
    this.byId = new Map(run.ops.map((op) => [op.functionID, op]));
    this.prefix = `step|${run.args.plan.id}:`;
  }

  now(): number {
    return Date.now();
  }

  async runStep<T>(fn: () => Promise<T>, name: string): Promise<T> {
    const record = this.take(name);
    const key = name.startsWith(this.prefix) ? name.slice(this.prefix.length) : null;
    if (!record) {
      // The order ops ended in is the run's own to find where it recorded none: every op it has a record of is over.
      if (name.startsWith('sched|')) return this.answer(await fn());
      if (key !== null) this.sent.set(key, this.run.cancelled ? undefined : 'nothing');
      return this.stayOpen();
    }
    if (!record.error) {
      if (key !== null) this.done[key] = { output: record.output };
      return this.answer(record.output as T);
    }
    const error: unknown = record.error;
    if (key !== null) this.sent.set(key, isStepBodyFailure(error) ? error.sent : undefined);
    // What ended the run itself is no outcome of the step.
    if (!isStepBodyFailure(error) || isRunLimitReached(error)) return this.stayOpen();
    if (key !== null) this.done[key] = { error: failureKept(error) };
    await this.answer(undefined);
    throw error;
  }

  async sleepms(ms: number, name: string): Promise<void> {
    this.take(RECORDED_SLEEP);
    // It ends as its time comes, whether or not the run was there to see it.
    if (ms > 0) return this.stayOpen();
    this.over(name, this.now());
    return this.answer(undefined);
  }

  async recv<T>(_topic: string, _options: unknown, name: string): Promise<T | null> {
    const record = this.take(RECORDED_RECV);
    this.next += 1;
    if (!record || record.error) return this.stayOpen();
    this.over(name, record.output);
    return this.answer((record.output ?? null) as T | null);
  }

  // The op of a wait keeps what it took, and that of a delay the time it ended, which its head recorded.
  private over(name: string, output: unknown): void {
    this.done[name] = { output: name.startsWith('deadline|') ? this.deadlines.get(name) : output };
  }

  private take(name: string): RecordedOp | undefined {
    const id = this.next++;
    const record = this.byId.get(id);
    if (record && record.name !== name) {
      throw new DeterminismError(`op ${id} is recorded as "${record.name}", and the walk came to "${name}"`);
    }
    if (record && name.startsWith('deadline|')) {
      this.deadlines.set(name, (record.output as { deadline: number }).deadline);
    }
    return record;
  }

  private async answer<T>(value: T): Promise<T> {
    this.answering += 1;
    if (this.next % OPS_PER_TURN === 0) await new Promise((resolve) => setImmediate(resolve));
    this.answering -= 1;
    this.settleSoon();
    return value;
  }

  private stayOpen<T>(): Promise<T> {
    return new Promise<T>((_resolve, reject) => {
      this.open.push(reject);
      this.settleSoon();
    });
  }

  // Everything between two ops runs without I/O, so once a turn of the event loop brings none, none will come.
  private settleSoon(): void {
    clearImmediate(this.quiet);
    this.quiet = setImmediate(() => {
      if (this.answering === 0) for (const reject of this.open.splice(0)) reject(new RecordEnds());
    });
  }
}

/** The substrate of a walk, which ends where the record does. */
class WalkingStep extends SequencedDurableStep {
  override isFatal(err: unknown): boolean {
    return err instanceof RecordEnds || super.isFatal(err);
  }
}

function failureKept({
  message,
  status,
  details,
  sent,
}: {
  message: string;
  status?: number;
  details?: Record<string, unknown>;
  sent?: Sent;
}) {
  return { message, ...(typeof status === 'number' ? { status, details } : {}), ...(sent ? { sent } : {}) };
}

/** Keeps what the walk is told of each step, in place of a run's rows. */
class StepsWalked implements Pick<RunRecorder, 'stepStarted' | 'stepFinished' | 'stepContinued'> {
  readonly steps = new Map<string, WalkedStep>();

  stepStarted(_run: string, key: string, nodeId: string, kind: RuntimeStepKind): Promise<boolean> {
    // A router has a row only where its condition read nothing, and is no step to run.
    if (kind !== 'if' && kind !== 'switch') this.steps.set(key, { nodeId, kind, state: 'open' });
    return Promise.resolve(true);
  }

  stepFinished(_run: string, key: string, _output: unknown, error: string | null): Promise<void> {
    const step = this.steps.get(key);
    if (step && error === null) step.state = 'done';
    return Promise.resolve();
  }

  stepContinued(_run: string, key: string): Promise<void> {
    this.steps.get(key)!.state = 'handled';
    return Promise.resolve();
  }
}

const REFUSED = (): never => {
  throw new Error('a walk over a record runs nothing');
};

function recorderOf(walked: StepsWalked): RunRecorder {
  const nothing = (): Promise<void> => Promise.resolve();
  return {
    stepStarted: walked.stepStarted.bind(walked),
    stepFinished: walked.stepFinished.bind(walked),
    stepContinued: walked.stepContinued.bind(walked),
    runStarted: nothing,
    runFinished: nothing,
    runUnwoundByCancel: nothing,
    runTreeResuming: nothing,
    stepAttempts: nothing,
    stepTryFailed: nothing,
    stepTryBegins: nothing,
    stepMovedOn: nothing,
    stepWarnings: nothing,
    stepResumed: nothing,
    forgetSubWorkflowCharges: nothing,
    runAnswered: (_run, stepKey) => Promise.resolve(stepKey),
    failedTries: () => Promise.resolve(null),
    stepRefusal: () => Promise.resolve(null),
    stepWaiting: (_run, _key, _topic, _ms, _delivery, due) => Promise.resolve(due ?? null),
    isStopped: () => Promise.resolve(false),
    runStatus: () => Promise.resolve(null),
    chargeSubWorkflowCall: () => Promise.resolve(true),
    chargeRunStep: () => Promise.resolve(null),
  };
}

/** Follows an ended run's record from its start, running nothing; null where the record doesn't tell one story, so nothing it says is proven. `stepMaxBytes` is what one step may return. */
export async function walkRun(run: RecordedRun, stepMaxBytes: number): Promise<WalkedRun | null> {
  const { args } = run;
  const ops = new RecordedOps(run);
  const walked = new StepsWalked();
  const routes: Record<string, number> = {};
  const loops = new LoopsBegun();
  const requests = new Map<string, { key: string; fields: () => string }>();
  const follower: RunFollower = {
    looped: (key, scope) => loops.add(key, scope),
    routed: (key, port) => void (routes[key] = port),
    requests: (stepKey, key, fields) => void requests.set(stepKey, { key, fields }),
  };
  const interpreter = new DagInterpreter(
    { runAction: REFUSED } as unknown as ConstructorParameters<typeof DagInterpreter>[0],
    undefined,
    undefined,
    { run: REFUSED } as unknown as ConstructorParameters<typeof DagInterpreter>[3],
    { call: REFUSED, askAgainIn: REFUSED },
    undefined,
    undefined,
    stepMaxBytes,
  );
  interpreter.setSubWorkflowRunner({ run: REFUSED });
  const ended = await interpreter
    .run(args.plan, {
      externalUserId: args.externalUserId,
      durable: new WalkingStep(ops),
      runId: args.runId ?? args.plan.id,
      recorder: recorderOf(walked),
      initialScope: args.initialScope,
      pins: args.pins,
      environment: args.environment,
      environmentId: args.environmentId,
      orgId: args.orgId,
      everyWaitByStep: true,
      budgetCharged: true,
      takenOver: args.takenOver,
      follower,
    })
    .then(
      () => null,
      (err: unknown) => err,
    );
  if (ended instanceof DeterminismError) return null;

  const done = { ...args.takenOver?.ops, ...ops.done };
  const begun: Record<string, BegunBefore> = {};
  for (const [key, step] of walked.steps) {
    if (step.state !== 'open') continue;
    if (spoiled(key, step, done, ops.sent)) step.state = 'spoiled';
    else begun[key] = openStep(key, step, ops.sent, done, requests.get(key), args.takenOver?.begun[key]);
  }
  return {
    steps: walked.steps,
    ops: done,
    routes: { ...args.takenOver?.routes, ...routes },
    loops,
    begun,
    sent: ops.sent,
  };
}

/** All a run of the same plan takes over from the run `runId`, which `walked` followed. */
export function takenOverFrom(runId: string, { steps, ops, routes, loops, begun }: WalkedRun): TakenOver {
  const kept = { ...ops };
  for (const key of Object.keys(begun)) {
    const failed = (op: string): boolean => 'error' in kept[op]!;
    // What an open step's own op, or its agent's model, failed with is what is tried again.
    for (const op of Object.keys(kept)) {
      if ((op === key || (op.startsWith(`${key}#`) && isModelTurn(op))) && failed(op)) delete kept[op];
    }
  }
  const over = [...steps].filter(([, { state }]) => state === 'done' || state === 'handled');
  const lists = loops.vars.length > 0 ? { loops: loops.loops, vars: loops.vars } : {};
  return { runId, ops: kept, routes, ...lists, steps: over.map(([key]) => key), begun };
}

// A step's op ended well, and the step failed all the same: its run's data grew too large with it.
function spoiled(
  key: string,
  { kind }: WalkedStep,
  done: Record<string, TakenOp>,
  sent: ReadonlyMap<string, unknown>,
): boolean {
  if (kind === 'waitForEvent') return Object.hasOwn(done, waitOp(key));
  if (kind === 'delay') return Object.hasOwn(done, delayOp(key));
  if (kind !== 'agent') return Object.hasOwn(done, key) && 'output' in done[key]!;
  const part = (op: string): boolean => op.startsWith(`${key}#`);
  const kept = Object.keys(done).filter(part);
  const failed = (op: string): boolean => isModelTurn(op) && 'error' in done[op]!;
  return kept.length > 0 && !kept.some(failed) && ![...sent.keys()].some((op) => part(op) && !(op in done));
}

function openStep(
  key: string,
  { kind }: WalkedStep,
  sent: ReadonlyMap<string, Sent | undefined>,
  done: Record<string, TakenOp>,
  request: { key: string; fields: () => string } | undefined,
  before: BegunBefore | undefined,
): BegunBefore {
  const now = kind === 'agent' ? cutCall(key, sent, done) : sends(kind) ? sentBy(sent, key) : 'nothing';
  const all = before ? bothSent(before.sent ?? undefined, now) : now;
  if (all !== 'unanswered') return { sent: all ?? null };
  try {
    return { sent: all, ...(request ? { request: { key: request.key, fields: request.fields() } } : {}) };
  } catch {
    // Too large to fill in, it never went out.
    return { sent: all };
  }
}

// A step that met no op never got as far as its request.
const sentBy = (sent: ReadonlyMap<string, Sent | undefined>, key: string): Sent | undefined =>
  sent.has(key) ? sent.get(key) : 'nothing';

const sends = (kind: RuntimeStepKind): boolean => kind === 'action' || kind === 'callWorkflow';

/** Whether `op` is an agent's question to its model, by its key. */
export const isModelTurn = (op: string): boolean => op.endsWith(':model');

// An agent's model changes nothing, and what a tool of its answered it goes on from: only a call cut off is made again.
function cutCall(
  key: string,
  sent: ReadonlyMap<string, Sent | undefined>,
  done: Record<string, TakenOp>,
): Sent | undefined {
  const cut = [...sent].filter(([op]) => op.startsWith(`${key}#`) && !isModelTurn(op) && !(op in done));
  return cut.reduce<Sent | undefined>((all, [, what]) => bothSent(all, what), 'nothing');
}

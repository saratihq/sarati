import { AsyncLocalStorage } from 'node:async_hooks';

import {
  ForwardingDurableStep,
  LaneCount,
  PassThroughDurableStep,
  type DurableStep,
  type EventWait,
  type Lane,
  type Outcome,
  type ParkHooks,
  type Pause,
} from '../providers/durable-step';

const POLL_MS = 25;

/** A step whose body has been entered and whose result its run has not taken yet. */
interface StepUnderWay {
  readonly name: string;
  /** It waits to begin or to try again. */
  waiting: boolean;
  /** The called run it is waiting for. */
  called: PassThroughDurableStep | null;
}

const stepUnderWay = new AsyncLocalStorage<StepUnderWay>();

const waits = (step: StepUnderWay): boolean => step.waiting || step.called?.parked() === true;

/** Runs a called run inside the durable step under way here, which only waits while the called run does. */
export async function callInStep<T>(run: (durable: PassThroughDurableStep) => Promise<T>): Promise<T> {
  const called = new PassThroughDurableStep();
  const step = stepUnderWay.getStore();
  if (step) step.called = called;
  try {
    return await run(called);
  } finally {
    if (step) step.called = null;
  }
}

/** A step still at work when a stop's time was up. */
export interface StepAtWork {
  runId: string;
  step: string;
}

/** The durable runs this process has under way, and what a stop needs of them: that no step begins, and to know when none is at work. */
export class RunsUnderWay {
  private readonly runs = new Set<StoppableDurableStep>();
  private readonly answering = new Map<string, number>();
  private callOff!: () => void;
  private readonly offCalled = new Promise<void>((resolve) => (this.callOff = resolve));

  constructor(private readonly stopping?: AbortSignal) {}

  get size(): number {
    return this.runs.size;
  }

  /** `work` on `substrate`, under the stop until it ends. */
  async run<T>(
    { runId, planId }: { runId: string; planId: string },
    substrate: DurableStep,
    work: (durable: DurableStep) => Promise<T>,
  ): Promise<T> {
    const durable = new StoppableDurableStep(substrate, this, runId, `${planId}:`);
    this.runs.add(durable);
    try {
      return await work(durable);
    } finally {
      this.runs.delete(durable);
    }
  }

  /** A run's `answer`: while a caller holds a request open for it, and doesn't take a handle once the service stops, the run's steps go on through a stop. */
  async answered<T>(runId: string, answer: Promise<T>, forHandle = false): Promise<T> {
    if (forHandle) return answer;
    this.answering.set(runId, (this.answering.get(runId) ?? 0) + 1);
    try {
      return await answer;
    } finally {
      const left = (this.answering.get(runId) ?? 1) - 1;
      if (left > 0) this.answering.set(runId, left);
      else this.answering.delete(runId);
    }
  }

  /** Lets every step begin again: the service closes and its process lives on, so its runs are seen through. */
  goOn(): void {
    this.callOff();
  }

  /** Resolves at once while `runId`'s steps may begin; from a stop's signal on, only if the stop is called off. */
  mayBegin(runId: string): Promise<void> | null {
    const held = this.stopping?.aborted === true && !this.answering.has(runId);
    return held ? this.offCalled : null;
  }

  /** Once HTTP has closed, so that no caller waits any more: until every run has ended or only waits, for `ms` at most; answers the steps still at work then. */
  async quiet(ms: number): Promise<StepAtWork[]> {
    this.answering.clear();
    const until = Date.now() + ms;
    while ([...this.runs].some((run) => !run.still()) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return this.atWork();
  }

  atWork(): StepAtWork[] {
    return [...this.runs].flatMap((run) => run.atWork());
  }
}

/** A durable run's substrate under a stop: a step the stop holds has begun nothing, so the next start runs it. */
class StoppableDurableStep extends ForwardingDurableStep {
  private readonly lanes = new LaneCount();
  private readonly steps = new Set<StepUnderWay>();

  constructor(
    inner: DurableStep,
    private readonly runs: RunsUnderWay,
    private readonly runId: string,
    private readonly prefix: string,
  ) {
    super(inner);
  }

  /** Whether every lane waits: on others, on an event or a timer, or in a step that waits itself. */
  still(): boolean {
    return this.lanes.allWaitBut([...this.steps].filter(waits).length);
  }

  atWork(): StepAtWork[] {
    return [...this.steps]
      .filter((step) => !waits(step))
      .map(({ name }) => ({
        runId: this.runId,
        step: name.startsWith(this.prefix) ? name.slice(this.prefix.length) : name,
      }));
  }

  // Held in its body: before it, the lane would keep the run's turn, and no step beside it could be recorded.
  override run<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const step: StepUnderWay = { name, waiting: false, called: null };
    return this.inner
      .run(name, () =>
        stepUnderWay.run(step, async () => {
          this.steps.add(step);
          await this.begin(step);
          return fn();
        }),
      )
      .finally(() => this.steps.delete(step));
  }

  override async waitInStep(ms: number): Promise<void> {
    const step = stepUnderWay.getStore();
    if (!step) return this.inner.waitInStep(ms);
    step.waiting = true;
    try {
      await this.inner.waitInStep(ms);
    } finally {
      step.waiting = false;
    }
    await this.begin(step);
  }

  override root<T>(fn: () => Promise<T>): Promise<T> {
    return this.inner.root(this.lanes.lane(fn));
  }

  override spawn(fn: () => Promise<unknown>): Lane {
    return this.inner.spawn(this.lanes.lane(fn));
  }

  override joinAny(lanes: readonly Lane[]): Promise<{ lane: Lane; outcome: Outcome }> {
    return this.lanes.waiting(this.inner.joinAny(lanes));
  }

  override joinAll(lanes: readonly Lane[]): Promise<Outcome[]> {
    return this.lanes.waiting(this.inner.joinAll(lanes));
  }

  override delay(pause: Pause, hooks: ParkHooks): Promise<Date | null> {
    return this.lanes.waiting(this.inner.delay(pause, hooks));
  }

  override waitForEvent<T = unknown>(wait: EventWait, hooks: ParkHooks): Promise<T | null> {
    return this.lanes.waiting(this.inner.waitForEvent<T>(wait, hooks));
  }

  private async begin(step: StepUnderWay): Promise<void> {
    const held = this.runs.mayBegin(this.runId);
    if (!held) return;
    step.waiting = true;
    await held;
    step.waiting = false;
  }
}

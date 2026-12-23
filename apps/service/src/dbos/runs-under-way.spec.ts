import { type DurableStep, PassThroughDurableStep } from '../providers/durable-step';
import { callInStep, RunsUnderWay } from './runs-under-way';

/** Longer than `quiet` takes to see that nothing is at work. */
const SOON_MS = 1_000;

const RUN = { runId: 'run', planId: 'plan' };
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** A promise, and how to resolve it. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  return { opened: new Promise<void>((resolve) => (open = resolve)), open };
}

describe('RunsUnderWay', () => {
  let stop: AbortController;
  let runs: RunsUnderWay;
  let began: string[];
  let ended: string[];

  beforeAll(() => jest.useFakeTimers({ doNotFake: ['setImmediate'], advanceTimers: true }));
  afterAll(() => jest.useRealTimers());

  beforeEach(() => {
    stop = new AbortController();
    runs = new RunsUnderWay(stop.signal);
    began = [];
    ended = [];
  });

  /** A run of `lanes` beside each other, on a substrate of its own. */
  const run = (...lanes: Array<(durable: DurableStep) => Promise<unknown>>) => {
    const whole = runs.run(RUN, new PassThroughDurableStep(), (durable) =>
      durable.root(() => durable.joinAll(lanes.map((lane) => durable.spawn(() => lane(durable))))),
    );
    whole.catch(() => undefined);
    return whole;
  };

  /** A step that has begun once it is in `began`, ended once in `ended`. */
  const step = (durable: DurableStep, name: string, work: () => Promise<unknown> = settled) =>
    durable
      .run(`plan:${name}`, () => {
        began.push(name);
        return work();
      })
      .then(() => ended.push(name));

  it('waits for each step at work, whose next one doesn’t begin after the signal', async () => {
    const [quick, slow] = [gate(), gate()];
    void run(
      (durable) => step(durable, 'quick', () => quick.opened).then(() => step(durable, 'quick2')),
      (durable) => step(durable, 'slow', () => slow.opened).then(() => step(durable, 'slow2')),
    );
    await settled();
    stop.abort();
    quick.open();
    expect(await runs.quiet(100)).toEqual([{ runId: 'run', step: 'slow' }]);
    slow.open();
    const asked = Date.now();
    expect(await runs.quiet(60_000)).toEqual([]);
    expect(Date.now() - asked).toBeLessThan(SOON_MS);
    expect([began, ended]).toEqual([
      ['quick', 'slow'],
      ['quick', 'slow'],
    ]);
    expect(runs.size).toBe(1);
  });

  it('waits for no step that waits itself: to try again, or for a called run that waits for an event', async () => {
    const working = gate();
    const wait = { name: 'ok', stepKey: 'ok', topic: 'ok', deliveryTopic: null, timeoutMs: 60_000 };
    const hooks = { parked: () => Promise.resolve(null), resumed: () => Promise.resolve() };
    void run(
      (durable) => step(durable, 'retries', () => durable.waitInStep(60_000)),
      (durable) =>
        step(durable, 'calls', () =>
          callInStep((called) =>
            called.root(async () => {
              await working.opened;
              await called.waitForEvent(wait, hooks);
            }),
          ),
        ),
    );
    await settled();
    stop.abort();
    expect(await runs.quiet(100)).toEqual([{ runId: 'run', step: 'calls' }]);
    working.open();
    const asked = Date.now();
    expect(await runs.quiet(60_000)).toEqual([]);
    expect(Date.now() - asked).toBeLessThan(SOON_MS);
  });

  it('lets every step begin again once the stop is called off', async () => {
    const first = gate();
    const whole = run((durable) => step(durable, 'one', () => first.opened).then(() => step(durable, 'two')));
    await settled();
    stop.abort();
    first.open();
    await runs.quiet(60_000);
    expect(began).toEqual(['one']);
    runs.goOn();
    await whole;
    expect(ended).toEqual(['one', 'two']);
    expect(runs.size).toBe(0);
  });

  it.each([
    ['go on for a caller who waits for the answer', false, ['one', 'two']],
    ['are held for a caller who takes a handle', true, ['one']],
  ])('after the signal, a run’s steps %s', async (_what, forHandle, expected) => {
    const [first, second] = [gate(), gate()];
    const whole = run((durable) =>
      step(durable, 'one', () => first.opened).then(() => step(durable, 'two', () => second.opened)),
    );
    void runs.answered('run', whole, forHandle);
    await settled();
    stop.abort();
    first.open();
    await settled();
    expect(began).toEqual(expected);
  });

  it('holds the steps of an answered run too once HTTP has closed, when nobody waits any more', async () => {
    const [first, second] = [gate(), gate()];
    const whole = run((durable) =>
      step(durable, 'one', () => first.opened)
        .then(() => step(durable, 'two', () => second.opened))
        .then(() => step(durable, 'three')),
    );
    void runs.answered('run', whole);
    await settled();
    stop.abort();
    first.open();
    await settled();
    const quiet = runs.quiet(60_000);
    second.open();
    expect(await quiet).toEqual([]);
    expect(began).toEqual(['one', 'two']);
    runs.goOn();
    await whole;
  });
});

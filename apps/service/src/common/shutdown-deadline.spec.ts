import { SHUTDOWN_WAIT_MS, ShutdownDeadline, ShuttingDown, settlesWithin } from './shutdown-deadline';

describe('ShutdownDeadline', () => {
  afterEach(() => jest.useRealTimers());

  it('counts every wait of a stop against one deadline, 8 s after the stop began', () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const deadline = new ShutdownDeadline();
    expect(deadline.remainingMs()).toBe(SHUTDOWN_WAIT_MS);

    jest.advanceTimersByTime(3_000);
    expect(deadline.remainingMs()).toBe(SHUTDOWN_WAIT_MS - 3_000);
    jest.advanceTimersByTime(1_000);
    expect(deadline.remainingMs()).toBe(SHUTDOWN_WAIT_MS - 4_000);
    jest.advanceTimersByTime(SHUTDOWN_WAIT_MS);
    expect(deadline.remainingMs()).toBe(0);
  });

  it('aborts its signal with ShuttingDown as the stop begins, and not before', () => {
    const deadline = new ShutdownDeadline();
    expect(deadline.signal.aborted).toBe(false);

    deadline.remainingMs();
    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.signal.reason).toBeInstanceOf(ShuttingDown);
  });
});

describe('settlesWithin', () => {
  it("settlesWithin answers false once its time is up, the work's failure still handled", async () => {
    await expect(settlesWithin(Promise.resolve('done'), 1_000)).resolves.toBe(true);
    await expect(settlesWithin(Promise.reject(new Error('failed')), 1_000)).resolves.toBe(true);

    let fail!: (err: Error) => void;
    const work = new Promise<string>((_, reject) => (fail = reject));
    await expect(settlesWithin(work, 10)).resolves.toBe(false);
    fail(new Error('failed after the time was up'));
    await new Promise((r) => setImmediate(r));
  });
});

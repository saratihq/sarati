import { Logger } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';

const lost = jest.fn<string | null, []>();
const shutdown = jest.fn<Promise<void>, [number]>(() => Promise.resolve());
jest.mock('./load', () => ({ tracing: { lost, shutdown } }));

import { SHUTDOWN_WAIT_MS, ShutdownDeadline } from '../common/shutdown-deadline';
import { endTracing, TracingModule } from './tracing.module';

describe('what tracing lost', () => {
  let deadline: ShutdownDeadline;
  const modules = { get: () => deadline } as unknown as ModuleRef;
  beforeEach(() => (deadline = new ShutdownDeadline()));
  afterEach(() => jest.restoreAllMocks());

  it('is said in the log once a minute at most, and not at all when nothing was', async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const module = new TracingModule(modules);
    module.onApplicationBootstrap();

    lost.mockReturnValueOnce('3 lost').mockReturnValue(null);
    jest.advanceTimersByTime(59_999);
    expect(warn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(3 * 60_000);
    expect(warn.mock.calls).toEqual([['3 lost']]);

    await module.onApplicationShutdown();
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });

  it('is said after the last send of a stop that ends the process itself, which gives the time it has left', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let delivered!: () => void;
    shutdown.mockReturnValueOnce(new Promise((resolve) => (delivered = resolve)));
    lost.mockReturnValueOnce('2 lost');
    const ended = endTracing(250);
    expect(shutdown).toHaveBeenLastCalledWith(250);
    await new Promise(setImmediate);
    expect(warn).not.toHaveBeenCalled();
    delivered();
    await ended;
    expect(warn.mock.calls).toEqual([['2 lost']]);
  });

  it('is said after a last send that has only the time the stop has left', async () => {
    jest.useFakeTimers();
    deadline.remainingMs();
    for (const [passed, left] of [
      [SHUTDOWN_WAIT_MS - 300, 300],
      [5_000, 0],
    ] as const) {
      jest.advanceTimersByTime(passed);
      await new TracingModule(modules).onApplicationShutdown();
      expect(shutdown).toHaveBeenLastCalledWith(left);
    }
    jest.useRealTimers();
  });
});

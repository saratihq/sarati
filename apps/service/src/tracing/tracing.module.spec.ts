import { Logger } from '@nestjs/common';

const lost = jest.fn<string | null, []>();
jest.mock('./load', () => ({ tracing: { lost, shutdown: () => Promise.resolve() } }));

import { TracingModule } from './tracing.module';

describe('what tracing lost', () => {
  it('is said in the log once a minute at most, and not at all when nothing was', async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const module = new TracingModule();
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
});

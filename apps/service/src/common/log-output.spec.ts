import fs from 'node:fs';

import { logOutput } from './log-output';

describe('logOutput', () => {
  afterEach(() => jest.restoreAllMocks());

  it('writes in the background until the stop, then directly, what was still queued first', () => {
    const background: string[] = [];
    const direct: string[] = [];
    // A write handed to the background never returns, as when every thread of the pool is stuck.
    jest.spyOn(fs, 'write').mockImplementation((_fd: number, line: string) => {
      background.push(line);
    });
    jest.spyOn(fs, 'writeSync').mockImplementation((_fd: number, line: string) => {
      direct.push(line);
      return Buffer.byteLength(line);
    });
    const stop = new AbortController();
    const output = logOutput(stop.signal);

    output.write('under way\n');
    output.write('queued\n');
    expect([background, direct]).toEqual([['under way\n'], []]);

    stop.abort();
    output.write('the last line\n');
    expect([background, direct]).toEqual([['under way\n'], ['queued\n', 'the last line\n']]);
  });
});

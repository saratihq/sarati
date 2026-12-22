import fs from 'node:fs';
import fsPromises from 'node:fs/promises';

import { Global, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { LogOutputModule, logOutput } from './log-output';

@Global()
@Module({})
class ImportedNext implements OnApplicationShutdown {
  onApplicationShutdown(): void {
    logOutput.write('its last line\n');
  }
}

describe('LogOutputModule, as a stop ends', () => {
  const never = new Promise<never>(() => undefined);
  let background: { line: string; done: () => void }[];
  let direct: string[];

  beforeEach(() => {
    background = [];
    direct = [];
    jest.spyOn(fs, 'write').mockImplementation(((
      _fd: number,
      line: string,
      done: (err: null, written: number) => void,
    ) => {
      background.push({ line, done: () => done(null, Buffer.byteLength(line)) });
    }) as unknown as typeof fs.write);
    jest.spyOn(fs, 'writeSync').mockImplementation((_fd: number, line: string) => {
      direct.push(line);
      return Buffer.byteLength(line);
    });
  });

  afterEach(() => {
    while (background.length > 0) background.shift()!.done();
    jest.restoreAllMocks();
  });

  it('waits for every line to be written in the background', async () => {
    jest.spyOn(fsPromises, 'stat').mockResolvedValue(fs.statSync('.'));
    logOutput.write('being written\n');
    logOutput.write('queued\n');
    let ended = false;
    const end = new LogOutputModule().onApplicationShutdown().then(() => (ended = true));

    background.shift()!.done();
    await new Promise((resolve) => setImmediate(resolve));
    expect([background.map((w) => w.line), ended]).toEqual([['queued\n'], false]);

    background.shift()!.done();
    await end;
    expect(direct).toEqual([]);
  });

  it('writes the line in flight and every queued one directly when the thread pool is stuck', async () => {
    jest.spyOn(fsPromises, 'stat').mockReturnValue(never);
    logOutput.write('being written\n');
    logOutput.write('queued\n');
    logOutput.write('the last line\n');

    await new LogOutputModule().onApplicationShutdown();
    expect(direct.join('')).toBe('being written\nqueued\nthe last line\n');
  });

  it('imported first, runs after the hook of every other module, a global one included', async () => {
    jest.spyOn(fsPromises, 'stat').mockReturnValue(never);
    const app = await Test.createTestingModule({ imports: [LogOutputModule, ImportedNext] }).compile();

    await app.close();
    expect(direct.join('')).toBe('its last line\n');
  });

  it('ends without the queued lines when nobody reads the log, as a direct write would hang', async () => {
    jest.spyOn(fsPromises, 'stat').mockResolvedValue(fs.statSync('.'));
    logOutput.write('being written\n');
    logOutput.write('queued\n');

    await new LogOutputModule().onApplicationShutdown();
    expect(direct).toEqual([]);
  });
});

import { url as debugged } from 'node:inspector';
import { extname, join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { Logger } from '@nestjs/common';

import { errorMessage } from '../common/error-message';
import { workerExecArgv } from './code-runner';

const WORKER_FILE = join(__dirname, `watchdog.worker${extname(__filename)}`);

/** What the watching thread is given: the count this process raises, how often to look, and after how many looks without a change to end it. */
export interface WatchdogData {
  beats: SharedArrayBuffer;
  everyMs: number;
  looks: number;
  /** What the last line of the log says. */
  msg: string;
}

/**
 * Ends the process by SIGKILL once it has not moved for `looks` looks of a thread of its own, `everyMs` apart: nothing
 * else ends a frozen service, and only one that ended is started again. The longest it stands still at work, while the
 * largest result a run may hold is stored, is 3 to 6 looks on a fast machine, so 180 leave room for a slow and busy one.
 */
export function startWatchdog({ everyMs = 1_000, looks = 180 } = {}): void {
  // Under a debugger it stands still on purpose.
  if (debugged()) return;
  const beats = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const beat = new Int32Array(beats);
  const msg = `The service has been frozen for ${looks} looks, ${everyMs} ms apart, and ends itself so that it can be started again`;
  const watching = new Worker(WORKER_FILE, {
    workerData: { beats, everyMs, looks, msg } satisfies WatchdogData,
    env: {},
    execArgv: workerExecArgv(),
  });
  watching.on('error', (err) =>
    new Logger('Watchdog').warn(`Nothing ends this service should it freeze: ${errorMessage(err)}`),
  );
  watching.unref();
  setInterval(() => Atomics.add(beat, 0, 1), everyMs).unref();
}

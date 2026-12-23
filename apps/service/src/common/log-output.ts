import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { setTimeout as after } from 'node:timers/promises';

import { Global, Module, type OnApplicationShutdown } from '@nestjs/common';
import pino from 'pino';

/** How long the end of a stop waits for the thread pool to answer, and then for the log's background writes on it. */
const WAIT_MS = 250;

/** The log's way to stdout, written in the background so a slow reader never holds the process up. */
export const logOutput: ReturnType<typeof pino.destination> = pino.destination({ dest: 1, sync: false });

const settlesInTime = (work: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    work.then(
      () => true,
      () => true,
    ),
    after(WAIT_MS, false, { ref: false }),
  ]);

/** Writes the log out as the last act of a stop, since the signal that then ends the process waits for no background write. */
async function writeLogOut(): Promise<void> {
  const written = once(logOutput, 'drain').catch(() => undefined);
  logOutput.write('');
  // Once the pool answers, only the log's reader can hold a write up, and a direct one would hang on it.
  if (await settlesInTime(stat('.'))) {
    await settlesInTime(written);
    return;
  }
  // `flushSync` leaves out the write in flight, which a stuck pool never makes.
  const { _writingBuf: inFlight } = logOutput as unknown as { _writingBuf: string };
  pino.destination({ dest: 1, sync: true }).write(inFlight);
  logOutput.flushSync();
}

/** Ends the process by the `signal` that asked it to stop, its log written out and nothing closed, as a crash ends it. */
export async function endProcess(signal: string): Promise<never> {
  await writeLogOut();
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  // No signal of its own ends a container's first process.
  process.exit(0);
}

/** Writes the log out when the service closes and its process lives on. Global and imported first, so that Nest runs its hook last. */
@Global()
@Module({})
export class LogOutputModule implements OnApplicationShutdown {
  onApplicationShutdown(): Promise<void> {
    return writeLogOut();
  }
}

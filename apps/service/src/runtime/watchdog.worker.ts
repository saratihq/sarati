import { write } from 'node:fs';
import { workerData } from 'node:worker_threads';

import type { WatchdogData } from './watchdog';

/** How long the last line has to be written, on a thread pool that may be stuck too. */
const SAY_MS = 250;

const { beats, everyMs, looks, msg } = workerData as WatchdogData;
const beat = new Int32Array(beats);
let seen = Atomics.load(beat, 0);
let still = 0;

// Its own looks are counted and not the clock, so a machine that slept, this thread with it, was not frozen.
const looking = setInterval(() => {
  const now = Atomics.load(beat, 0);
  still = now === seen ? still + 1 : 0;
  seen = now;
  if (still < looks) return;
  clearInterval(looking);
  const said = { level: 60, time: Date.now(), pid: process.pid, context: 'Watchdog', msg };
  write(1, `${JSON.stringify(said)}\n`, () => undefined);
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), SAY_MS);
}, everyMs);

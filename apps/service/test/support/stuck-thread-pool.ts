import { execFileSync } from 'node:child_process';
import { mkdtempSync, open } from 'node:fs';
import { join } from 'node:path';

import { runDir } from './run-dir';

/** libuv's default pool, which a file read, a DNS lookup and a background log write all need a thread of. */
const POOL_THREADS = 4;

// Preloaded into a service under test: from its stop signal on, each pool thread is stuck opening a pipe nobody writes to.
const pipe = join(mkdtempSync(join(runDir(), 'stuck-pool-')), 'pipe');
execFileSync('mkfifo', [pipe]);
process.prependOnceListener('SIGTERM', () => {
  for (let i = 0; i < POOL_THREADS; i++) open(pipe, 'r', () => undefined);
});

import { rmSync } from 'node:fs';

import dropRunDatabases from './database-teardown';
import reportStrayEgress from './no-egress-teardown';
import { runDir } from './run-dir';

/** Fails the run on stray egress and on workers that outlived it, and drops the run's databases and removes its directory either way. */
export default async function e2eGlobalTeardown(): Promise<void> {
  try {
    reportStrayEgress();
  } finally {
    await dropRunDatabases();
    rmSync(runDir(), { recursive: true, force: true });
  }
}

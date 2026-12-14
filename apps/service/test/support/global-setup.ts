import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import e2eDatabaseSetup from './database-setup';
import { EGRESS_SPOOL_ENV } from './no-egress';
import { makeRunDir, reapOrphanedRunDirs, RUN_DIR_ENV } from './run-dir';

/** Sets up the run's databases and its own directory, which holds its egress spool and earlier builds, reaping first what killed runs left. */
export default async function e2eGlobalSetup(): Promise<void> {
  await e2eDatabaseSetup();
  try {
    const reaped = reapOrphanedRunDirs();
    if (reaped.length > 0)
      console.warn(`e2e runs: removed from ${tmpdir()} the ${reaped.join(', ')} of killed runs`);
  } catch (err) {
    // Fail-open: a killed run's leftovers cost disk, never a run.
    console.warn(`e2e runs: cleanup of killed runs failed: ${(err as Error).message}`);
  }
  const run = makeRunDir();
  process.env[RUN_DIR_ENV] = run;
  const spool = join(run, 'egress');
  mkdirSync(spool);
  process.env[EGRESS_SPOOL_ENV] = spool;
}

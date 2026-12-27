import { Logger } from '@nestjs/common';

import { endPrograms } from '../backup/program';
import { prepareRestore, Refused } from '../backup/restore';
import { errorMessage } from '../common/error-message';

const log = (line: string): void => void process.stdout.write(`sarati restore: ${line}\n`);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    endPrograms();
    process.exit(1);
  });
}

// docker/all-in-one/restore.sh runs it before anything else starts, and moves what it gets ready into place.
async function main(): Promise<void> {
  Logger.overrideLogger(false);
  const [work, record, database, keys] = process.argv.slice(2);
  const volume = { work: work!, record: record!, database: database || null, keys: keys || null };
  await prepareRestore(process.env, volume, log);
}

main().catch((err: unknown) => {
  log(err instanceof Refused ? err.message : `${errorMessage(err)}.`);
  log('Nothing was brought back, and the volume is as it was.');
  process.exit(1);
});

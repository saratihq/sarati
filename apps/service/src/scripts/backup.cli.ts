import { Logger } from '@nestjs/common';

import { endPrograms } from '../backup/program';
import { takeTurn } from '../backup/turn';
import { errorMessage } from '../common/error-message';

const AN_HOUR = 3_600;

// docker/all-in-one/backup.sh reads from stdout how many seconds to wait, so everything else goes to stderr.
const log = (line: string): void => void process.stderr.write(`sarati backup: ${line}\n`);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    endPrograms();
    process.exit(1);
  });
}

async function main(): Promise<void> {
  Logger.overrideLogger(false);
  const seconds = await takeTurn(process.env, log).catch((err: unknown) => {
    log(`${errorMessage(err)}.`);
    return AN_HOUR;
  });
  process.stdout.write(`${seconds}\n`);
}

void main();

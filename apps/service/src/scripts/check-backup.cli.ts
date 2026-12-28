import { Logger } from '@nestjs/common';

import { endPrograms } from '../backup/program';
import { ResticFailed } from '../backup/restic';
import { readSettings } from '../backup/settings';
import { loadState } from '../backup/state';
import { removeLeftovers } from '../backup/trial';
import { newestNight, restoreOnTrial, wholeCopy } from '../backup/turn';
import { moment } from '../mail/templates/workflow-failed';
import { fail, runCli } from './operator-cli';

const USAGE =
  'Usage: sarati-check-backup [--ask]\n  --ask  asks for the passphrase, to prove that your own copy of it opens the backup';

// Restores the newest copy, with the passphrase sarati-check-backup asked for if it did, into a database of its own, compares it with what was counted when it was made, and deletes it again.
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const ask = args[0] === '--ask';
  if (args.length > (ask ? 1 : 0)) fail(USAGE);
  const { settings, wrong } = readSettings(process.env);
  if (!settings) fail(wrong.join('\n'));
  await removeLeftovers();
  const state = await loadState();
  const { night } = await newestNight(settings, state.install);
  if (!night) fail('There is no complete backup of this Sarati yet.');

  const passphrase = ask ? (process.env.ASKED_PASSPHRASE ?? '') : settings.passphrase;
  process.stdout.write(`Restoring the copy from ${moment(night.startedAt)}. This takes a few minutes.\n`);
  const counts = await restoreOnTrial(state, { ...settings, passphrase }, night).catch((err: unknown) => {
    if (err instanceof ResticFailed && err.wrongPassphrase) {
      fail('This passphrase does not open the backup.');
    }
    throw err;
  });
  process.stdout.write(`The backup opens${ask ? ' with your passphrase' : ''}. ${wholeCopy(counts)}\n`);
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.once(signal, () => {
    endPrograms();
    process.exit(1);
  });
}

Logger.overrideLogger(false);
runCli(main);

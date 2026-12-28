import { fail, runCli } from './operator-cli';
import { promptHidden } from './prompt';

const MINUTES = 5;

// docker/all-in-one/sarati-check-backup reads the passphrase from stdout, so the prompt goes to stderr.
async function main(): Promise<void> {
  const limit = setTimeout(
    () => fail(`\nNo passphrase came within ${MINUTES} minutes, so nothing was checked.`),
    MINUTES * 60_000,
  );
  const passphrase = await promptHidden('Passphrase: ', process.stderr);
  clearTimeout(limit);
  if (!passphrase) fail('No passphrase was typed.');
  process.stdout.write(passphrase);
}

runCli(main);

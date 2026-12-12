import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BREACHED_PASSWORDS_FILE,
  breachListText,
  parseBreachList,
} from '../../src/auth/local/breached-passwords';

const USAGE =
  'Usage: pnpm --filter @sarati/service data:breached-passwords <password list, one per line> [output file]';

// Writes the same file for the same passwords, so a regenerated list diffs only by what it gained or lost.
function main(): void {
  const [source, output = join(__dirname, '..', '..', 'data', BREACHED_PASSWORDS_FILE), ...extra] =
    process.argv.slice(2);
  if (!source || extra.length > 0) throw new Error(USAGE);
  const text = breachListText(readFileSync(source, 'utf8'));
  const kept = parseBreachList(text).size;
  writeFileSync(output, text);
  process.stdout.write(`Wrote ${kept} passwords to ${output}.\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

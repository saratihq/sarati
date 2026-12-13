import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DISPOSABLE_DOMAINS_FILE,
  disposableListText,
  parseDisposableList,
} from '../../src/auth/local/disposable-domains';

const USAGE =
  'Usage: pnpm --filter @sarati/service data:disposable-domains <disposable_email_blocklist.conf> [output file]';

function main(): void {
  const [source, output = join(__dirname, '..', '..', 'data', DISPOSABLE_DOMAINS_FILE), ...extra] =
    process.argv.slice(2);
  if (!source || extra.length > 0) throw new Error(USAGE);
  const text = disposableListText(readFileSync(source, 'utf8'));
  const kept = parseDisposableList(text).size;
  writeFileSync(output, text);
  process.stdout.write(`Wrote ${kept} domains to ${output}.\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

import { writeSync } from 'node:fs';
import { registerHooks } from 'node:module';

// Preloaded into a service under test: at each SIGWINCH, which Nest does not take for a stop as it does SIGUSR2, it writes what the process has loaded so far, packages by name and files of ours by path, in order.
const loaded = new Set<string>();
registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    const inPackage = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(found.url)?.[1];
    loaded.add(inPackage ?? found.url.replace(/^.*\/apps\/service\//, ''));
    return found;
  },
});
process.on('SIGWINCH', () => writeSync(1, `loaded ${JSON.stringify([...loaded])}\n`));

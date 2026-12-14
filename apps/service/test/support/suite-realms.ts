import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

// A worker's first suite can stay in memory to its end, so six leaves room.
const MAX_RETAINED = 6;
// Past the longest deadline a suite can leave a request on, oauth-token's 30 s, so a suite still held then is leaked.
const RELEASED_WITHIN_MS = 40_000;
const COLLECT_EVERY_MS = 100;

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as NodeJS.GCFunction;
setFlagsFromString('--no-expose-gc');

let ended: { testPath: string; realm: WeakRef<object> }[] = [];

/** Remembers a suite's realm as the suite ends, so a later suite can tell whether it was freed. */
export function suiteEnded(testPath: string, realm: object): void {
  ended.push({ testPath, realm: new WeakRef(realm) });
}

/** Collects until at most {@link MAX_RETAINED} ended suites are in memory, and fails, naming them, when more still are after {@link RELEASED_WITHIN_MS}. */
export async function assertEndedSuitesFreed(): Promise<void> {
  const giveUp = Date.now() + RELEASED_WITHIN_MS;
  // A WeakRef keeps its target alive until the job that made or read it ends.
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (;;) {
    gc({ type: 'major', execution: 'sync', flavor: 'last-resort' });
    ended = ended.filter(({ realm }) => realm.deref() !== undefined);
    if (ended.length <= MAX_RETAINED) return;
    if (Date.now() >= giveUp) break;
    await new Promise((resolve) => setTimeout(resolve, COLLECT_EVERY_MS));
  }
  const retained = ended.map(({ testPath }) => testPath);
  ended = [];
  throw new Error(
    `${retained.length} ended e2e suites are still in memory after ${RELEASED_WITHIN_MS / 1000} s of last-resort GCs, ` +
      `and at most ${MAX_RETAINED} may be: ${retained.join(', ')}`,
  );
}

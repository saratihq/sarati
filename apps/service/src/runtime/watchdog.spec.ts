import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as after } from 'node:timers/promises';

/** A look every 100 ms, and frozen after 20 of them. */
const LOOKS = { everyMs: 100, looks: 20 };
const FROZEN_MS = LOOKS.everyMs * LOOKS.looks;

const started: ChildProcess[] = [];

/** Starts a process that watches itself, says so, and then runs `then`; collects what it wrote. */
function watched(then: string) {
  const script = `
    require(${JSON.stringify(join(__dirname, 'watchdog.ts'))}).startWatchdog(${JSON.stringify(LOOKS)});
    const still = (ms) => { for (const until = Date.now() + ms; Date.now() < until; ); };
    setTimeout(() => { process.stdout.write('watched\\n'); ${then} }, 1500);`;
  const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', script], {
    cwd: join(__dirname, '..', '..'),
  });
  started.push(child);
  const ended = once(child, 'close') as Promise<[code: number | null, signal: string | null]>;
  const run = { child, ended, log: '' };
  child.stdout.on('data', (chunk: Buffer) => (run.log += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (run.log += chunk.toString()));
  return run;
}

describe('the watchdog', () => {
  // One the watchdog failed to end would run on for ever.
  afterEach(() => started.splice(0).forEach((child) => child.kill('SIGKILL')));

  it('ends a process that no longer moves by a kill signal, and says so in the log', async () => {
    const run = watched('for (;;);');
    expect(await run.ended).toEqual([null, 'SIGKILL']);
    expect(JSON.parse(run.log.split('\n')[1]!)).toMatchObject({
      level: 60,
      time: expect.any(Number),
      context: 'Watchdog',
      msg: expect.stringContaining('has been frozen for 20 looks'),
    });
  }, 60_000);

  it('leaves alone one that stands still for less, again and again, and holds up no process that has nothing left to do', async () => {
    const quarter = `still(${FROZEN_MS / 4});`;
    const run = watched(
      `let n = 0; const go = () => { ${quarter} if (++n < 6) setTimeout(go, 100); }; go();`,
    );
    expect([await run.ended, run.log]).toEqual([[0, null], 'watched\n']);
  }, 60_000);

  it('takes a process paused as a whole, as on a laptop asleep, for no freeze', async () => {
    const run = watched(`setTimeout(() => process.stdout.write('awake\\n'), ${FROZEN_MS});`);
    await once(run.child.stdout, 'data');
    run.child.kill('SIGSTOP');
    await after(FROZEN_MS * 2);
    run.child.kill('SIGCONT');
    expect([await run.ended, run.log]).toEqual([[0, null], 'watched\nawake\n']);
  }, 60_000);
});

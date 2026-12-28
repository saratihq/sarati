import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MINUTE = 60_000;

/** Load a program under `src/scripts` as its own process would, until `process.exit`. */
function load(name: string, mocks: Record<string, object>): { exit: jest.SpyInstance; said: () => string } {
  const exit = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  jest.isolateModules(() => {
    for (const [path, mock] of Object.entries(mocks)) jest.doMock(path, () => mock);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(`./${name}`);
  });
  return { exit, said: () => stderr.mock.calls.map(([text]) => String(text)).join('') };
}

const never = (): Promise<never> => new Promise<never>(() => undefined);

describe("the backup's programs", () => {
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  const before = new Map(signals.map((signal) => [signal, process.listeners(signal)]));
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.resetModules();
    for (const path of ['./prompt', '../backup/turn', '../backup/program', '../backup/state'])
      jest.dontMock(path);
    for (const signal of signals) {
      for (const own of process.listeners(signal)) {
        if (!before.get(signal)!.includes(own)) process.removeListener(signal, own);
      }
    }
  });

  it.each(
    ['backup.cli', 'check-backup.cli'].flatMap((name) => signals.map((signal) => [name, signal] as const)),
  )('%s ends what it has running on %s, and then itself', (name, signal) => {
    const endPrograms = jest.fn();
    const { exit } = load(name, {
      '../backup/program': { endPrograms },
      '../backup/turn': { takeTurn: never, tellLockedOut: never, newestNight: never },
      '../backup/state': { loadState: never },
    });
    exit.mockClear();
    const added = process.listeners(signal).filter((own) => !before.get(signal)!.includes(own));
    expect(added).toHaveLength(1);
    (added[0] as () => void)();
    expect(endPrograms).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('the question for the passphrase ends after five minutes without an answer', () => {
    jest.useFakeTimers();
    const { exit, said } = load('ask-passphrase.cli', { './prompt': { promptHidden: never } });
    jest.advanceTimersByTime(5 * MINUTE - 1);
    expect(exit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(said()).toContain('No passphrase came within 5 minutes, so nothing was checked.');
  });

  it('the question for the passphrase says so when nothing was typed', async () => {
    const { exit, said } = load('ask-passphrase.cli', {
      './prompt': { promptHidden: () => Promise.resolve('') },
    });
    await new Promise(setImmediate);
    expect(exit).toHaveBeenCalledWith(1);
    expect(said()).toBe('No passphrase was typed.\n');
  });
});

/** docker/all-in-one/sarati-check-backup with its folders moved and every program it starts one that notes the call. */
describe('sarati-check-backup', () => {
  let dir = '';
  const called = (): string[] => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
  const program = (name: string, body: string): void => {
    writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  };
  const check = (...args: string[]): number | null => {
    const script = readFileSync(join(__dirname, '../../../../docker/all-in-one/sarati-check-backup'), 'utf8')
      .replaceAll('/run/sarati-backup', join(dir, 'run'))
      .replaceAll('/data/backup', join(dir, 'data'))
      .replaceAll('/opt/sarati/service', dir);
    const env = { PATH: `${join(dir, 'bin')}:${process.env.PATH}` };
    return spawnSync('/bin/sh', ['-c', script, 'sarati-check-backup', ...args], { env }).status;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sarati-check-'));
    for (const folder of ['bin', 'run', 'data']) mkdirSync(join(dir, folder));
    writeFileSync(join(dir, 'run/settings'), '');
    writeFileSync(join(dir, 'data/state.json'), '{}');
    program('id', 'echo 0');
    program('su-exec', 'shift; exec "$@"');
    program('flock', `echo lock >> '${dir}/calls'`);
    program(
      'node',
      `case $1 in *ask-passphrase*) echo ask >> '${dir}/calls'; [ ! -e '${dir}/nobody' ] || exit 1; echo typed ;;
       *) echo "check $2 with \${ASKED_PASSPHRASE-its own}" >> '${dir}/calls' ;; esac`,
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('asks for the passphrase before it takes the lock', () => {
    expect(check('--ask')).toBe(0);
    expect(called()).toEqual(['ask', 'lock', 'check --ask with typed']);
  });

  it('never takes the lock when nobody answers', () => {
    writeFileSync(join(dir, 'nobody'), '');
    expect(check('--ask')).toBe(1);
    expect(called()).toEqual(['ask']);
    expect(existsSync(join(dir, 'data/lock'))).toBe(false);
  });

  it('asks nothing without --ask', () => {
    expect(check()).toBe(0);
    expect(called()).toEqual(['lock', 'check  with its own']);
  });
});

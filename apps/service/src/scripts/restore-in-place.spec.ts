import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const SCRIPT = join(__dirname, '../../../../docker/all-in-one/restore.sh');

// macOS has no flock.
const FLOCK = `perl -e 'use Fcntl ":flock"; open(my $fd, "<&=", $ARGV[1]) or die $!; exit(flock($fd, LOCK_EX | LOCK_NB) ? 0 : 1)' -- "$@"`;

/** docker/all-in-one/restore.sh with stand-ins for what needs root: `stat` says whose folder it is from a list, and the restore itself is a script. */
describe("the one-container image's restore, before anything else starts", () => {
  let dir = '';
  const at = (...path: string[]): string => join(dir, ...path);
  const read = (...path: string[]): string => readFileSync(at(...path), 'utf8');
  const program = (name: string, script: string): void => {
    writeFileSync(at('bin', name), `#!/bin/sh\n${script}\n`);
    chmodSync(at('bin', name), 0o755);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sarati-in-place-'));
    for (const folder of ['bin', 'data']) mkdirSync(at(folder));
    program('chown', ':');
    program('flock', FLOCK);
    program('stat', `[ -e "$3" ] && cat "${at('owner')}"`);
    writeFileSync(at('owner'), 'backup');
    program(
      'su-exec',
      `echo asked >> "${at('calls')}"; [ -f "${at('restore')}" ] || exit 0; shift 5; . "${at('restore')}"`,
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const opts = (env: Record<string, string>): { cwd: string; env: Record<string, string> } => ({
    cwd: dir,
    env: { PATH: `${at('bin')}${delimiter}${process.env.PATH}`, ...env },
  });
  // A start that goes on says so, and whether it still holds the lock then.
  const scriptOf = (before = ''): string[] => {
    const call = `restore_if_asked "${at('data')}" "${at('data/postgres')}" "${at('data/secrets.env')}"`;
    const on = 'if (: <&9) 2>/dev/null; then echo LOCKED; else echo ON; fi';
    return ['-c', `set -e; . "${SCRIPT}"; ${before} ${call}; ${on}`];
  };
  /** A start: what it printed, and whether it went on. */
  const start = (env: Record<string, string> = {}, before = ''): { on: boolean; said: string } => {
    const run = spawnSync('/bin/sh', scriptOf(before), { ...opts(env), encoding: 'utf8', timeout: 5_000 });
    return { on: run.stdout.endsWith('ON\n'), said: run.stdout };
  };
  /** A start that is left running, in a process group of its own, once `file` is there. */
  async function startUntil(file: string): Promise<ChildProcess> {
    const child = spawn('/bin/sh', scriptOf(), { ...opts(ASKED), detached: true, stdio: 'ignore' });
    for (let i = 0; !existsSync(at(file)); i += 1) {
      if (i > 200) throw new Error(`${file} does not come`);
      await sleep(25);
    }
    return child;
  }
  const endOf = (child: ChildProcess): Promise<unknown> =>
    new Promise((resolve) => child.once('close', (code) => resolve(code)));
  const ASKED = { SARATI_RESTORE: 'latest' };

  /** Everything a finished restore leaves in its folder. */
  function ready(): void {
    mkdirSync(at('data/.restore/new/db'), { recursive: true });
    writeFileSync(at('data/.restore/new/db/PG_VERSION'), '16');
    writeFileSync(at('data/.restore/new/secrets.env'), 'KEYS');
    writeFileSync(at('data/.restore/new/state.json'), 'STATE');
    writeFileSync(at('data/.restore/ready.json'), 'RECORD');
  }
  function expectInPlace(): void {
    expect([read('data/postgres/PG_VERSION'), read('data/secrets.env')]).toEqual(['16', 'KEYS']);
    expect([read('data/backup/state.json'), read('data/restored.json')]).toEqual(['STATE', 'RECORD']);
    expect(existsSync(at('data/.restore'))).toBe(false);
  }

  it('does nothing without SARATI_RESTORE but clear away what an earlier one left', () => {
    mkdirSync(at('data/.restore/new'), { recursive: true });
    expect(start()).toEqual({ on: true, said: 'ON\n' });
    expect([readdirSync(at('data')), existsSync(at('calls'))]).toEqual([[], false]);
  });

  it('puts what the restore got ready into place, over an empty database folder', () => {
    mkdirSync(at('data/postgres'));
    writeFileSync(
      at('restore'),
      `echo "[$3$4]" > "${at('holds')}"; mkdir -p "$1/new/db"; echo 16 > "$1/new/db/PG_VERSION"; echo K > "$1/new/secrets.env"; echo S > "$1/new/state.json"; echo R > "$1/ready.json"`,
    );
    const { on, said } = start(ASKED);
    expect([on, said]).toEqual([
      true,
      expect.stringContaining('the copy is in place. Remove SARATI_RESTORE'),
    ]);
    expect([read('holds'), read('data/postgres/PG_VERSION'), read('data/restored.json')]).toEqual([
      '[]\n',
      '16\n',
      'R\n',
    ]);
  });

  it.each(['postgres/PG_VERSION', 'secrets.env'])('says that the volume holds %s already', (held) => {
    mkdirSync(at('data/postgres'));
    writeFileSync(at('data', held), 'mine');
    writeFileSync(at('restore'), `echo "database: $3, keys: $4" > "${at('holds')}"; exit 1`);
    expect(start(ASKED).on).toBe(false);
    const [database, keys] = held === 'secrets.env' ? ['', at('data', held)] : [at('data/postgres'), ''];
    expect(read('holds')).toBe(`database: ${database}, keys: ${keys}\n`);
    expect(existsSync(at('data/.restore'))).toBe(false);
    expect(read('data', held)).toBe('mine');
  });

  it('stops the start when the restore fails, and keeps its folder with the count of downloads', () => {
    writeFileSync(at('restore'), 'echo 1 > "$1/downloads.json"; exit 1');
    expect(start(ASKED).on).toBe(false);
    expect(read('data/.restore/downloads.json')).toBe('1\n');
    expect(start(ASKED).on).toBe(false);
    expect(readdirSync(at('data'))).toEqual(['.restore']);
  });

  const GETS_READY = `mkdir -p "$1/new/db"; echo 16 > "$1/new/db/PG_VERSION"; echo KEYS > "$1/new/secrets.env"; echo STATE > "$1/new/state.json"; echo RECORD > "$1/ready.json"`;

  it('lets no other start near the volume while one brings a copy back, asked to or not', async () => {
    writeFileSync(
      at('restore'),
      `mkdir -p "$1/new"; echo mine > "$1/new/half"; while [ -e "${at('bin')}" ] && [ ! -e "${at('go')}" ]; do sleep 0.05; done; ${GETS_READY}`,
    );
    const first = await startUntil('data/.restore/new/half');
    const ended = endOf(first);
    try {
      for (const env of [ASKED, {}]) {
        expect(start(env)).toEqual({
          on: false,
          said: expect.stringContaining('another start is bringing a copy back on this volume right now'),
        });
      }
      expect([read('calls'), read('data/.restore/new/half')]).toEqual(['asked\n', 'mine\n']);
    } finally {
      writeFileSync(at('go'), '');
    }
    expect(await ended).toBe(0);
    expect(read('data/restored.json')).toBe('RECORD\n');
  });

  it('begins again after a start that was killed halfway, even when something that one had started runs on', async () => {
    const leaves = `const { pid } = require('node:child_process').spawn('sleep', ['20'], { detached: true, stdio: 'ignore' });
      require('node:fs').writeFileSync('${at('left')}', String(pid)); setTimeout(() => {}, 20_000);`;
    writeFileSync(at('killed.js'), leaves);
    writeFileSync(at('restore'), `exec "${process.execPath}" "${at('killed.js')}"`);
    const killed = await startUntil('left');
    const ended = endOf(killed);
    try {
      expect(start(ASKED).on).toBe(false);
      process.kill(-killed.pid!, 'SIGKILL');
      await ended;
      writeFileSync(at('restore'), GETS_READY);
      expect(start(ASKED).on).toBe(true);
      expect(read('data/restored.json')).toBe('RECORD\n');
      expect(() => process.kill(Number(read('left')), 0)).not.toThrow();
    } finally {
      process.kill(Number(read('left')), 'SIGKILL');
    }
  });

  it.each(['db', 'secrets.env', 'state.json'])('finishes a move that was cut off after %s', (last) => {
    ready();
    const cut = `mv() { command mv "$@"; case "$1" in */${last}) exit 9 ;; esac; };`;
    expect(start({}, cut).on).toBe(false);
    expect(start().on).toBe(true);
    expectInPlace();
  });

  it('never moves a copy over a database that is there', () => {
    ready();
    mkdirSync(at('data/postgres'));
    writeFileSync(at('data/postgres/PG_VERSION'), 'mine');
    const { on, said } = start();
    const wayOut = `is in the way of the copy. To keep the database that is there, delete ${at('data/.restore')}.`;
    expect([on, said]).toEqual([false, expect.stringContaining(wayOut)]);
    expect(read('data/postgres/PG_VERSION')).toBe('mine');
    rmSync(at('data/.restore'), { recursive: true });
    expect([start().on, read('data/postgres/PG_VERSION')]).toEqual([true, 'mine']);
  });

  it('trusts no folder that another user made, or a link to one', () => {
    ready();
    writeFileSync(at('owner'), 'node');
    expect(start().on).toBe(true);
    expect(readdirSync(at('data'))).toEqual([]);

    writeFileSync(at('owner'), 'backup');
    mkdirSync(at('elsewhere'));
    writeFileSync(at('elsewhere/ready.json'), 'x');
    symlinkSync(at('elsewhere'), at('data/.restore'));
    expect(start().on).toBe(true);
    expect([readdirSync(at('data')), readdirSync(at('elsewhere'))]).toEqual([[], ['ready.json']]);
  });
});

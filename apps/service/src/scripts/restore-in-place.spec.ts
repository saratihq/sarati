import { spawnSync } from 'node:child_process';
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

const SCRIPT = join(__dirname, '../../../../docker/all-in-one/restore.sh');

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
    program('stat', `[ -e "$3" ] && cat "${at('owner')}"`);
    writeFileSync(at('owner'), 'backup');
    program(
      'su-exec',
      `echo asked >> "${at('calls')}"; [ -f "${at('restore')}" ] || exit 0; shift 5; . "${at('restore')}"`,
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A start: what it printed, and whether it went on. */
  const start = (env: Record<string, string> = {}, before = ''): { on: boolean; said: string } => {
    const call = `restore_if_asked "${at('data')}" "${at('data/postgres')}" "${at('data/secrets.env')}"`;
    const run = spawnSync('/bin/sh', ['-c', `set -e; . "${SCRIPT}"; ${before} ${call}; echo ON`], {
      env: { PATH: `${at('bin')}${delimiter}${process.env.PATH}`, ...env },
      encoding: 'utf8',
    });
    return { on: run.stdout.endsWith('ON\n'), said: run.stdout };
  };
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
      `echo "[$3]" > "${at('holds')}"; mkdir -p "$1/new/db"; echo 16 > "$1/new/db/PG_VERSION"; echo K > "$1/new/secrets.env"; echo S > "$1/new/state.json"; echo R > "$1/ready.json"`,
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
    writeFileSync(at('restore'), `echo "$3" > "${at('holds')}"; exit 1`);
    expect(start(ASKED).on).toBe(false);
    expect(read('holds')).toBe(`${at('data', held.split('/')[0]!)}\n`);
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
    expect([on, said]).toEqual([false, expect.stringContaining('is in the way of the copy')]);
    expect(read('data/postgres/PG_VERSION')).toBe('mine');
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

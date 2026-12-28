import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { endPrograms, firstError, lastWords, runProgram, startProgram } from './program';

const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
const sh = (script: string, ...args: string[]): [string, string[]] => ['sh', ['-c', script, 'sh', ...args]];

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('it did not happen within 5 s');
}

describe('runProgram', () => {
  let dir = '';
  beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), 'sarati-program-'))));
  afterEach(() => rm(dir, { recursive: true, force: true }));

  // restic with a pg_dump under it: the child writes its pid, then neither ends by itself.
  const parentAndChild = 'echo $$ > "${1%pid}parent"; sh -c \'echo $$ > "$1"; exec sleep 60\' sh "$1" & wait';
  const childPid = async (): Promise<number> =>
    Number(await readFile(join(dir, 'pid'), 'utf8').catch(() => ''));

  it('hands over its input and nothing of this process but `env`', async () => {
    const end = await runProgram(...sh('cat; echo "${HOME-none}"; echo oops >&2; exit 3'), {
      env,
      input: 'in ',
    });
    expect(end).toEqual({ code: 3, stdout: 'in none\n', stderr: 'oops\n' });
  });

  it('ends a program and what it started once its time is over', async () => {
    const limit = new AbortController();
    const run = runProgram(...sh(parentAndChild, join(dir, 'pid')), { env, limit: limit.signal });
    await until(async () => (await childPid()) > 0);
    const pid = await childPid();
    limit.abort(new Error('time is over'));
    await expect(run).rejects.toThrow('time is over');
    await until(() => !alive(pid));
  });

  it('ends every program and what each started when this one is told to stop', async () => {
    const run = runProgram(...sh(parentAndChild, join(dir, 'pid')), { env });
    await until(async () => (await childPid()) > 0);
    const pid = await childPid();
    endPrograms();
    expect(await run).toMatchObject({ code: null });
    await until(() => !alive(pid));
  });

  it('notes down the numbers of what is running, for whoever has to end it once this one is gone', async () => {
    const file = join(dir, 'programs');
    process.env.BACKUP_PROGRAMS = file;
    try {
      const { child, ended } = startProgram('sleep', ['600'], env);
      expect(await readFile(file, 'utf8')).toBe(`${child.pid}\n`);
      endPrograms();
      await ended;
      expect(await readFile(file, 'utf8')).toBe('');
    } finally {
      endPrograms();
      delete process.env.BACKUP_PROGRAMS;
    }
  });

  it('ends what a program left behind when it was killed', async () => {
    const run = runProgram(...sh(parentAndChild, join(dir, 'pid')), { env });
    await until(async () => (await childPid()) > 0);
    const pid = await childPid();
    process.kill(Number(await readFile(join(dir, 'parent'), 'utf8')), 'SIGKILL');
    expect(await run).toMatchObject({ code: null });
    await until(() => !alive(pid));
  });

  it('fails for a program that is not there', async () => {
    await expect(runProgram('no-such-program', [], { env })).rejects.toThrow('ENOENT');
  });

  it('keeps the beginning and the end of what a program says, however much it is', async () => {
    const { stderr } = await runProgram(
      ...sh(
        'echo first >&2; i=0; while [ $i -lt 3000 ]; do echo between >&2; i=$((i+1)); done; echo last >&2',
      ),
      { env },
    );
    expect(stderr).toMatch(/^first\n[^]*last\n$/);
    expect(stderr.length).toBeLessThan(9_000);
  });

  it('names the first error of a Postgres program without the row it is about', () => {
    const copy = [
      'pg_restore: while PROCESSING TOC:',
      'pg_restore: from TOC entry 3; 0 16386 TABLE DATA people me',
      'pg_restore: error: COPY failed for table "people": ERROR:  invalid input syntax for type integer: "somebody@example.com"',
      'CONTEXT:  COPY people, line 1, column id: "somebody@example.com"',
    ];
    expect(firstError(copy.join('\n'))).toBe(
      'pg_restore: error: COPY failed for table "people": ERROR:  invalid input syntax for type integer: […]',
    );
    expect(firstError('pg_restore: error: could not execute query: ERROR:  relation "a" exists\nmore')).toBe(
      'pg_restore: error: could not execute query: ERROR:  relation "a" exists',
    );
    expect(firstError(`pg_dump: error: ${'x'.repeat(500)}`)).toHaveLength(300);
    expect(firstError('somebody@example.com\n')).toBeNull();
  });

  it('quotes the last line that says something', () => {
    expect(lastWords('first\nFatal: no\n\n')).toBe('Fatal: no');
    expect(lastWords('')).toBe('no reason given');
  });
});

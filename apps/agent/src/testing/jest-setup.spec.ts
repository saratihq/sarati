import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const AGENT = join(__dirname, '..', '..');
const SMALL_SPEC = 'src/common/bearer.spec.ts';

describe('running jest by itself', () => {
  let dir: string;
  let real: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'own-home-'));
    real = join(dir, 'real');
    mkdirSync(real);
    mkdirSync(join(dir, 'temporary'));
    symlinkSync(real, join(dir, 'link'));
    writeFileSync(
      join(dir, 'account.cjs'),
      `const os = require('node:os'); const { userInfo } = os;
       os.userInfo = () => ({ ...userInfo(), homedir: ${JSON.stringify(real)} });`,
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const jestWithHome = (home: string) =>
    spawnSync(
      process.execPath,
      ['-r', join(dir, 'account.cjs'), require.resolve('jest/bin/jest'), '--runTestsByPath', SMALL_SPEC],
      {
        cwd: AGENT,
        env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home },
        encoding: 'utf8',
      },
    );

  it.each(['real', 'real/', 'link'])(
    "runs no test on the account's own home (%s)",
    (home) => {
      const run = jestWithHome(`${dir}/${home}`);
      expect(run.stderr).toContain('Run pnpm test');
      expect(run.stderr).toContain('Tests:       0 total');
      expect(run.status).toBe(1);
    },
    60_000,
  );

  it('runs them on any other', () => {
    const run = jestWithHome(join(dir, 'temporary'));
    expect(run.stderr).toMatch(/Tests: +[1-9]\d* passed/);
    expect(run.status).toBe(0);
  }, 60_000);
});

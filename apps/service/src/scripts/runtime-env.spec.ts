import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WRITER = join(__dirname, '../../../../docker/all-in-one/runtime-env.sh');

const HOSTILE = [
  "it's",
  "''",
  '$(touch RAN)',
  '`touch RAN`',
  'a; touch RAN',
  'a && touch RAN',
  'a | touch RAN',
  '"quoted" \\back\\slash $HOME ${PATH}',
  '  spaced  out  ',
  '#not a comment',
];

function sh(
  dir: string,
  script: string,
  env: Record<string, string> = {},
): { status: number | null; stdout: string } {
  const run = spawnSync('/bin/sh', ['-c', script], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    encoding: 'utf8',
  });
  return { status: run.status, stdout: run.stdout };
}

describe("the one-container image's /data/runtime.env, which the sarati-* tools source", () => {
  it.each(HOSTILE)('gives back %j exactly under /bin/sh, running nothing it holds', (value) => {
    const dir = mkdtempSync(join(tmpdir(), 'sarati-runtime-env-'));
    try {
      const databaseUrl = `postgresql://sarati:${value}@db.example:5432/sarati`;
      const written = sh(dir, '. "$WRITER" && write_runtime_env runtime.env', {
        WRITER,
        DATABASE_URL: databaseUrl,
        FRONTEND_URL: value,
      });
      expect(written.status).toBe(0);

      const read = sh(dir, '. ./runtime.env && printf "%s|%s" "$DATABASE_URL" "$FRONTEND_URL"');
      expect(read).toEqual({ status: 0, stdout: `${databaseUrl}|${value}` });
      expect(existsSync(join(dir, 'RAN'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The env var naming the run's own directory, which its global setup makes and every process of the run inherits. */
export const RUN_DIR_ENV = 'E2E_RUN_DIR';

const RUN_DIR_PREFIX = 'sarati-e2e-run-';
const OWNER = new RegExp(`^${RUN_DIR_PREFIX}(\\d+)-`);

/** Makes this run's directory in `dir`, named for the process that owns it. */
export function makeRunDir(dir = tmpdir()): string {
  return mkdtempSync(join(dir, `${RUN_DIR_PREFIX}${process.pid}-`));
}

/** This run's directory, which its global setup made. */
export function runDir(): string {
  const dir = process.env[RUN_DIR_ENV];
  if (!dir) {
    throw new Error(
      `${RUN_DIR_ENV} is unset: run this suite under a jest config whose globalSetup runs test/support/global-setup.ts`,
    );
  }
  return dir;
}

/** Removes from `dir` the directories of runs whose process is gone — killed before their teardown — and returns their names. */
export function reapOrphanedRunDirs(dir = tmpdir()): string[] {
  return readdirSync(dir).filter((name) => {
    const owner = OWNER.exec(name)?.[1];
    if (owner === undefined || isRunning(Number(owner))) return false;
    rmSync(join(dir, name), { recursive: true, force: true });
    return true;
  });
}

// Signal 0 only asks whether the process exists; EPERM says it does, under another user.
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

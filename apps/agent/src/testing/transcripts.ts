import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { INSTALL_MARKER, installMarker } from '../composer/sdk-home';

/** An SDK home that does not exist, so no transcript is ever found in it. */
export const NO_SDK_HOME = join(tmpdir(), randomUUID());

/** An hour ago in the seconds `utimesSync` takes: idle past every sweep threshold. */
export const AN_HOUR_AGO = Date.now() / 1000 - 3600;

/** Writes a session transcript into `dir`, idle for an hour unless `young`; its session id. */
export function plantTranscript(dir: string, young = false): string {
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  writeFileSync(join(dir, `${id}.jsonl`), '{}\n');
  if (!young) utimesSync(join(dir, `${id}.jsonl`), AN_HOUR_AGO, AN_HOUR_AGO);
  return id;
}

/** The id of a process that has exited. */
export const exitedPid = (): number => spawnSync(process.execPath, ['-e', '0']).pid;

/** Marks `home` as the home of the agent `pid` installed at `install`, last marked `daysAgo`. */
export function markHome(
  home: string,
  { install, pid, daysAgo }: { install: string; pid: number; daysAgo: number },
): void {
  mkdirSync(home, { recursive: true });
  const file = join(home, INSTALL_MARKER);
  writeFileSync(file, installMarker(pid, install));
  const at = Date.now() / 1000 - daysAgo * 86_400;
  utimesSync(file, at, at);
}

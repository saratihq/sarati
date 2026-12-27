import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hasRoom, loadCopy, readCopy, withCluster } from './copy';
import type { Counts } from './database';
import type { Restic } from './restic';

const FOLDER = 'sarati-trial-';

/** The server has no room to restore the copy beside Sarati, so nothing was found out about it. */
export class NoRoom extends Error {
  constructor() {
    super('there is no room on this server to restore the copy beside Sarati');
    this.name = 'NoRoom';
  }
}

/** Delete what a trial restore that was cut off left behind. */
export async function removeLeftovers(): Promise<void> {
  const left = (await readdir(tmpdir())).filter((name) => name.startsWith(FOLDER));
  await Promise.allSettled(left.map((name) => rm(join(tmpdir(), name), { recursive: true, force: true })));
}

/** Restore the night `restic` reads into a database of its own and compare it with what was counted when it was made; throws with the reason when it isn't whole. */
export async function tryNight(restic: Restic, limit: AbortSignal): Promise<Counts> {
  const copy = await readCopy(restic);
  if (!(await hasRoom(tmpdir(), copy.checked))) throw new NoRoom();

  const dir = await mkdtemp(join(tmpdir(), FOLDER));
  try {
    return await withCluster({ dir, encoding: copy.checked.encoding, keep: false }, limit, (urlOf) =>
      loadCopy(restic, copy, urlOf('postgres'), limit),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

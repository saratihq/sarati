import { mkdtemp, readdir, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { type Counts, countsOf, openDatabase, opensASecret } from './database';
import type { NightChecked, NightKeys } from './night';
import { NIGHT_FILES } from './nights';
import { type Ended, firstError, runProgram, startProgram } from './program';
import type { Restic } from './restic';

const FOLDER = 'sarati-trial-';
const USER = 'sarati';
const START_TRIES = 120;
/** A restored database takes about its size, while its indexes are built somewhat more. */
const ROOM = 1.5;
const ROOM_BESIDES = 300e6;

/** The server has no room to restore the copy beside Sarati, so nothing was found out about it. */
export class NoRoom extends Error {
  constructor() {
    super('there is no room on this server to restore the copy beside Sarati');
    this.name = 'NoRoom';
  }
}

/** The copy was read, and it is not what it should be; trying again would find the same. */
export class BadCopy extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'BadCopy';
  }
}

/** Delete what a trial restore that was cut off left behind. */
export async function removeLeftovers(): Promise<void> {
  const left = (await readdir(tmpdir())).filter((name) => name.startsWith(FOLDER));
  await Promise.allSettled(left.map((name) => rm(join(tmpdir(), name), { recursive: true, force: true })));
}

/** Restore the night `restic` reads into a database of its own and compare it with what was counted when it was made; throws with the reason when it isn't whole. */
export async function tryNight(restic: Restic, limit: AbortSignal): Promise<Counts> {
  const checked = JSON.parse(await restic.read(NIGHT_FILES.checked)) as NightChecked;
  const keys = JSON.parse(await restic.read(NIGHT_FILES.keys)) as NightKeys;
  const { bavail, bsize } = await statfs(tmpdir());
  if (bavail * bsize < checked.databaseBytes * ROOM + ROOM_BESIDES) throw new NoRoom();

  const dir = await mkdtemp(join(tmpdir(), FOLDER));
  try {
    return await withCluster(dir, checked.encoding, limit, async (url) => {
      await restore(restic, url, limit);
      const db = await openDatabase(url);
      try {
        const counts = await countsOf(db);
        assertSame(counts, checked);
        if ((await opensASecret(db, keys.FERNET_KEY)) === false) {
          throw new BadCopy('the key in the copy opens none of the logins in it');
        }
        return counts;
      } finally {
        await db.end();
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function assertSame(found: Counts, checked: Counts): void {
  for (const what of ['accounts', 'workflows', 'versions'] as const) {
    if (found[what] !== checked[what]) {
      throw new BadCopy(
        `it holds ${found[what]} ${what}, but ${checked[what]} were counted when it was made`,
      );
    }
  }
}

const env = (): Record<string, string> => ({ PATH: process.env.PATH ?? '' });

function assertWell(what: string, { code, stderr }: Ended): void {
  if (code !== 0) throw new Error(firstError(stderr) ?? `${what} ended with ${code ?? 'a signal'}`);
}

/** Run `work` with a Postgres nobody else can reach, whose data goes to `dir`. */
async function withCluster<T>(
  dir: string,
  encoding: string,
  limit: AbortSignal,
  work: (url: string) => Promise<T>,
): Promise<T> {
  const data = join(dir, 'db');
  const initdb = ['-D', data, '-U', USER, '-A', 'trust', '-E', encoding, '--locale=C', '--no-sync'];
  assertWell('initdb', await runProgram('initdb', initdb, { env: env(), limit }));
  const settings = {
    listen_addresses: '',
    unix_socket_directories: dir,
    max_connections: '5',
    shared_buffers: '32MB',
    maintenance_work_mem: '32MB',
    max_parallel_maintenance_workers: '0',
    max_wal_size: '128MB',
    wal_level: 'minimal',
    max_wal_senders: '0',
    fsync: 'off',
    synchronous_commit: 'off',
    full_page_writes: 'off',
    autovacuum: 'off',
  };
  const postgres = startProgram(
    'postgres',
    ['-D', data, ...Object.entries(settings).flatMap(([name, value]) => ['-c', `${name}=${value}`])],
    env(),
    limit,
  );
  postgres.child.stdout.resume();
  try {
    const socket = encodeURIComponent(dir);
    await answers(`postgresql://${USER}@${socket}/postgres`, postgres.child, limit);
    return await work(`postgresql://${USER}@${socket}/postgres`);
  } finally {
    postgres.child.kill('SIGQUIT');
    await postgres.ended;
  }
}

async function answers(url: string, child: { exitCode: number | null }, limit: AbortSignal): Promise<void> {
  for (let i = 0; ; i += 1) {
    limit.throwIfAborted();
    try {
      await (await openDatabase(url)).end();
      return;
    } catch (err) {
      if (child.exitCode !== null || i >= START_TRIES) throw err;
      await sleep(500);
    }
  }
}

async function restore(restic: Restic, url: string, limit: AbortSignal): Promise<void> {
  const { program: source, whole } = restic.stream(NIGHT_FILES.dump);
  const target = startProgram(
    'pg_restore',
    ['--exit-on-error', '--no-password', `--dbname=${url}`],
    env(),
    limit,
  );
  target.child.stdout.resume();
  // The first to end badly says why; the other one's broken pipe only follows from it.
  const failures: unknown[] = [];
  const note = (err: unknown): void => void failures.push(err);
  await Promise.all([
    whole.catch(note),
    target.ended.then((end) => assertWell('pg_restore', end)).catch(note),
    pipeline(source.child.stdout, target.child.stdin).catch(() => undefined),
  ]);
  limit.throwIfAborted();
  if (failures.length > 0) throw failures[0];
}

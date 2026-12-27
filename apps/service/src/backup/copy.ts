import { mkdtemp, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { type Counts, countsOf, openDatabase, opensASecret } from './database';
import type { NightChecked, NightKeys } from './night';
import { NIGHT_FILES } from './nights';
import { type Ended, firstError, runProgram, startProgram } from './program';
import type { Restic } from './restic';

/** Who the bundled database belongs to (docker/all-in-one/boot.sh). */
const USER = 'sarati';
const START_TRIES = 120;
/** A restored database takes about its size, while its indexes are built somewhat more. */
const ROOM = 1.5;
const ROOM_BESIDES = 300e6;

/** The copy was read, and it is not what it should be; trying again would find the same. */
export class BadCopy extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'BadCopy';
  }
}

/** The two small files of a night, which say what its dump must hold. */
export interface Copy {
  checked: NightChecked;
  keys: NightKeys;
}

/** Read the two small files of a night; throws {@link BadCopy} when the night was made under another name than the bucket lists it by. */
export async function readCopy(restic: Restic): Promise<Copy> {
  const checked = JSON.parse(await restic.read(NIGHT_FILES.checked)) as NightChecked;
  const keys = JSON.parse(await restic.read(NIGHT_FILES.keys)) as NightKeys;
  if (keys.folder !== restic.folder) {
    throw new BadCopy(
      `the bucket lists it as ${restic.folder}, but it was made as ${keys.folder}: somebody with the key of the bucket has renamed it`,
    );
  }
  return { checked, keys };
}

/** Whether the copy `checked` tells of can be restored in `dir`. */
export async function hasRoom(dir: string, checked: NightChecked): Promise<boolean> {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize >= checked.databaseBytes * ROOM + ROOM_BESIDES;
}

/** Load the dump `restic` reads into the empty database `url`, and compare it with what was counted when it was made; throws with the reason when it isn't whole. */
export async function loadCopy(
  restic: Restic,
  { checked, keys }: Copy,
  url: string,
  limit: AbortSignal,
): Promise<Counts> {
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

/** What boot.sh's own initdb goes by, so that a database made here sorts and tells capitals from small letters as a new one does. */
const localeOf = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      value && /^(LANG|LC_[A-Z]+|TZ)$/.test(name) ? [[name, value]] : [],
    ),
  );

/** Throw why a program ended badly, if it did. */
export function assertWell(what: string, { code, stderr }: Ended): void {
  if (code !== 0) throw new Error(firstError(stderr) ?? `${what} ended with ${code ?? 'a signal'}`);
}

/** Where {@link withCluster} keeps the data of the Postgres it runs in `dir`. */
export const dataIn = (dir: string): string => join(dir, 'db');

/** Run `work` with a Postgres nobody else can reach, whose data goes to {@link dataIn} `dir`; with `keep`, all of it is on the disk once this resolves. */
export async function withCluster<T>(
  { dir, encoding, keep }: { dir: string; encoding: string; keep: boolean },
  limit: AbortSignal,
  work: (urlOf: (database: string) => string, socket: string) => Promise<T>,
): Promise<T> {
  const data = dataIn(dir);
  const initdb = ['-D', data, '-U', USER, '-A', 'trust', '-E', encoding, '--no-sync'];
  assertWell('initdb', await runProgram('initdb', initdb, { env: { ...env(), ...localeOf() }, limit }));
  // A name of its own: a Postgres left over from a killed start deletes its socket by its path when it ends.
  const socket = await mkdtemp(join(dir, 'pg-'));
  const settings = {
    listen_addresses: '',
    unix_socket_directories: socket,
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
  const stop = (signal: NodeJS.Signals): Promise<Ended> => {
    postgres.child.kill(signal);
    return postgres.ended;
  };
  const urlOf = (database: string): string =>
    `postgresql://${USER}@${encodeURIComponent(socket)}/${database}`;
  let result: T;
  try {
    await answers(urlOf('postgres'), postgres.child, limit);
    result = await work(urlOf, socket);
  } catch (err) {
    await stop('SIGQUIT');
    throw err;
  }
  if (!keep) {
    await stop('SIGQUIT');
    return result;
  }
  assertWell('postgres', await stop('SIGINT'));
  assertWell('initdb', await runProgram('initdb', ['-D', data, '--sync-only'], { env: env(), limit }));
  return result;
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

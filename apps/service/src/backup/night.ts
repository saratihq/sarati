import type { Client } from 'pg';

import { errorMessage } from '../common/error-message';
import {
  maximumReport,
  notDeletedReport,
  otherInstallReport,
  sizeOf as inWords,
  smallReport,
} from '../mail/templates/backup';
import type { BackupStorage, Removal } from './backup-storage';
import { type Counts, countsOf, namedUrl, opensASecret, sizeOf } from './database';
import {
  bytesOf,
  enoughOf,
  folderOf,
  isSnapshot,
  type Night,
  NIGHT_FILES,
  nightsIn,
  smallUntil,
  spare,
  spent,
} from './nights';
import { Restic } from './restic';
import type { BackupSettings } from './settings';
import { type BackupState, type ProblemKind, raise } from './state';

const ROOM = 1.1;
const GB = 1e9;

/** What a night's `keys.json` holds: what opens the stored secrets, and what the copy was made by. */
export interface NightKeys {
  SECRET_KEY: string;
  FERNET_KEY: string;
  version: string;
  newestMigration: string;
  /** The folder it was made in: whoever has only the bucket's key can rename a night, but not change this. */
  folder: string;
}

/** What a night's `checked.json` holds, counted in the same moment as the dump. */
export interface NightChecked extends Counts {
  databaseBytes: number;
  encoding: string;
}

/** What making a night needs. */
export interface NightWork {
  state: BackupState;
  settings: BackupSettings;
  storage: BackupStorage;
  db: Client;
  databaseUrl: string;
  keys: Omit<NightKeys, 'folder'>;
  limit: AbortSignal;
  log: (line: string) => void;
}

/** Make this night's copy, check it, and delete what is no longer kept; answers the copy as the bucket lists it. */
export async function makeNight(work: NightWork, startedAt: Date): Promise<Night> {
  const { state, storage, db, keys, limit, log } = work;
  if ((await opensASecret(db, keys.FERNET_KEY)) === false) {
    throw new Error('the FERNET_KEY in use opens none of the logins stored in the database');
  }
  await makeRoom(work, startedAt);

  const folder = folderOf(state.install, startedAt);
  await upload(work, new Restic(work.settings, folder, limit));

  const now = new Date();
  const versions = await storage.versions();
  const nights = nightsIn(versions, now);
  const made = nights.find((night) => night.folder === folder);
  if (!made?.complete) throw new Error('the bucket does not list the copy that was just uploaded');
  log(`${folder} is complete: ${inWords(made.bytes)}, ${inWords(bytesOf(versions))} in the bucket.`);
  await tidy(work, nights, bytesOf(versions), now);
  return made;
}

async function upload({ db, databaseUrl, keys }: NightWork, restic: Restic): Promise<void> {
  await restic.init();
  const kept: NightKeys = { ...keys, folder: restic.folder };
  await restic.save(NIGHT_FILES.keys, JSON.stringify(kept));
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const { rows } = await db.query<{ snapshot: string }>('SELECT pg_export_snapshot() AS snapshot');
  const counts = await countsOf(db);
  const { bytes, encoding } = await sizeOf(db);
  await restic.saveOutputOf(NIGHT_FILES.dump, [
    'pg_dump',
    '--format=custom',
    '--compress=0',
    '--exclude-schema=pgboss',
    `--snapshot=${rows[0]!.snapshot}`,
    `--dbname=${namedUrl(databaseUrl)}`,
  ]);
  await db.query('COMMIT');
  await restic.check();
  const checked: NightChecked = { ...counts, databaseBytes: bytes, encoding };
  await restic.save(NIGHT_FILES.checked, JSON.stringify(checked));
}

/** Delete what is no longer kept, then as much as this night's copy needs, unless it won't fit even then. */
async function makeRoom(work: NightWork, now: Date): Promise<void> {
  const { state, settings, storage, db } = work;
  const versions = await storage.versions();
  const own = nightsIn(versions, now).filter((night) => night.install === state.install);
  const done = spent(own);
  let used = bytesOf(versions);
  for (const night of done) used -= bytesOf((await clearAway(work, night, now)).deleted);

  if (settings.maxBytes === null) return;
  const last = own.find((night) => night.complete)?.bytes ?? (await sizeOf(db)).bytes;
  const needed = last * ROOM;
  let left = spare(own.filter((night) => !done.includes(night)));
  while (used + needed > settings.maxBytes) {
    const night = enoughOf(left, used + needed - settings.maxBytes)?.[0];
    if (!night) {
      throw new Error(
        `the bucket holds ${inWords(used)}, and this copy needs about ${inWords(needed)} more, which is over the maximum of ${inWords(settings.maxBytes)}. SARATI_BACKUP_MAX_GB would have to be at least ${Math.ceil((used + needed) / GB)}`,
      );
    }
    used -= bytesOf((await clearAway(work, night, now)).deleted);
    left = left.filter((other) => other !== night);
  }
}

/** Delete the nights no longer kept, and note what somebody should know about the bucket. */
async function tidy(work: NightWork, nights: Night[], held: number, now: Date): Promise<void> {
  const { state, settings } = work;
  const own = nights.filter((night) => night.install === state.install);
  let total = held;
  let refused = 0;
  for (const night of spent(own)) {
    const removal = await clearAway(work, night, now);
    total -= bytesOf(removal.deleted);
    refused += removal.refused.length;
  }

  const note = (kind: ProblemKind, isSo: boolean, report: () => Parameters<typeof raise>[2]): void => {
    if (isSo) raise(state, kind, report(), now);
    else delete state.problems[kind];
  };
  const newest = own[0]!;
  const others = [...new Set(nights.map((night) => night.install))].filter((id) => id !== state.install);
  const max = settings.maxBytes ?? Infinity;
  note('small', newest.small, () =>
    smallReport({ at: newest.startedAt, bytes: newest.bytes }, smallUntil(own)),
  );
  note('other-install', others.length > 0, () => otherInstallReport(others));
  note('not-deleted', refused > 0, () => notDeletedReport(refused));
  note('maximum', total > max, () => maximumReport(total, max));
}

/** Delete a night as far as the storage lets it; whatever goes wrong is only logged, since it takes nothing from the new copy. */
async function clearAway({ storage, log }: NightWork, night: Night, now: Date): Promise<Removal> {
  try {
    const removal = await removeNight(storage, night, now);
    if (removal.locked.length > 0) log(`${night.folder} is still locked and goes later.`);
    else if (removal.refused.length > 0)
      log(`the storage refused to delete ${night.folder}: ${removal.answers.join(', ')}.`);
    else log(`${night.folder} is no longer kept and was deleted.`);
    return removal;
  } catch (err) {
    log(`${night.folder} could not be deleted this time: ${errorMessage(err)}.`);
    return { deleted: [], locked: [], refused: [], answers: [] };
  }
}

/** Delete a night, its snapshots first: while the storage keeps one of those, the rest stays too, since a complete night must open. */
async function removeNight(storage: BackupStorage, night: Night, now: Date): Promise<Removal> {
  const snapshots = night.versions.filter((version) => isSnapshot(night, version));
  const first = await storage.remove(snapshots, now);
  if (night.complete && first.locked.length + first.refused.length > 0) return first;
  const others = night.versions.filter((version) => !isSnapshot(night, version));
  const rest = await storage.remove(others, now);
  return {
    deleted: [...first.deleted, ...rest.deleted],
    locked: [...first.locked, ...rest.locked],
    refused: [...first.refused, ...rest.refused],
    answers: [...new Set([...first.answers, ...rest.answers])],
  };
}

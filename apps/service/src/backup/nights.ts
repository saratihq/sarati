import type { StoredVersion } from './backup-storage';

/** How many complete nights are kept. */
export const NIGHTS_KEPT = 7;
/** The files restic saves for a night: the keys, the dump, and what was counted, saved once its check had passed. */
export const NIGHT_FILES = { keys: 'keys.json', dump: 'sarati.dump', checked: 'checked.json' } as const;

const FILES_OF_A_COMPLETE_NIGHT = Object.keys(NIGHT_FILES).length;
/** Never deleted to make room, of the normal nights and of the small ones. */
const NIGHTS_SPARED = 2;
const SMALL = 1 / 10;
const DAY_MS = 24 * 60 * 60_000;
/** How old the newest normal night gets before small ones count as normal. */
const SMALL_FOR_MS = 30 * DAY_MS;
const FOLDER = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\//;
const SNAPSHOT = /^snapshots\/[0-9a-f]{64}$/;

/** One night's folder in the bucket, as its listing shows it. */
export interface Night {
  /** `<install id>/<UTC time>`, without a closing slash. */
  folder: string;
  install: string;
  startedAt: Date;
  /** What it takes up, hidden versions included. */
  bytes: number;
  versions: StoredVersion[];
  /** restic writes a snapshot's file last, so three of them mean all three were saved. */
  complete: boolean;
  /** Under a tenth of the largest complete night made before it. */
  small: boolean;
}

/** The folder a night begun at `startedAt` goes to. */
export function folderOf(install: string, startedAt: Date): string {
  const stamp = startedAt
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replace(/[-:]/g, '');
  return `${install}/${stamp}`;
}

export const bytesOf = (versions: { size: number }[]): number =>
  versions.reduce((sum, version) => sum + version.size, 0);

/** Whether deleting this version is what makes its night a broken-off one. */
export const isSnapshot = (night: Night, version: StoredVersion): boolean =>
  SNAPSHOT.test(version.key.slice(night.folder.length + 1));

/** Every night in the bucket, of every install, newest first. */
export function nightsIn(versions: StoredVersion[], now: Date): Night[] {
  const folders = new Map<string, StoredVersion[]>();
  for (const version of versions) {
    const prefix = FOLDER.exec(version.key)?.[0];
    if (!prefix) continue;
    const held = folders.get(prefix);
    if (held) held.push(version);
    else folders.set(prefix, [version]);
  }
  const nights = [...folders].map(([prefix, held]) => nightOf(prefix, held));
  nights.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  for (const install of new Set(nights.map((n) => n.install))) {
    markSmall(
      nights.filter((n) => n.install === install && n.complete),
      now,
    );
  }
  return nights;
}

function nightOf(prefix: string, versions: StoredVersion[]): Night {
  const [, install, year, month, day, hour, minute, second] = FOLDER.exec(prefix)!;
  const night: Night = {
    folder: prefix.slice(0, -1),
    install: install!,
    startedAt: new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`),
    bytes: bytesOf(versions),
    versions,
    complete: false,
    small: false,
  };
  const saved = versions.filter((v) => v.latest && !v.deleteMarker && isSnapshot(night, v));
  night.complete = saved.length >= FILES_OF_A_COMPLETE_NIGHT;
  return night;
}

function markSmall(newestFirst: Night[], now: Date): void {
  let largest = 0;
  for (const night of [...newestFirst].reverse()) {
    night.small = night.bytes < largest * SMALL;
    largest = Math.max(largest, night.bytes);
  }
  const until = smallUntil(newestFirst);
  if (until && now > until) for (const night of newestFirst) night.small = false;
}

/** Until when small nights of one install don't count as normal, or null when it has no normal night. */
export function smallUntil(nights: Night[]): Date | null {
  const normal = nights.find((n) => n.complete && !n.small);
  return normal ? new Date(normal.startedAt.getTime() + SMALL_FOR_MS) : null;
}

/** What no longer has to be kept of one install's `nights`, newest first: broken-off ones, and complete ones past the newest seven, small ones counted by themselves. */
export function spent(nights: Night[]): Night[] {
  const complete = nights.filter((n) => n.complete);
  return [
    ...nights.filter((n) => !n.complete),
    ...complete.filter((n) => n.small).slice(NIGHTS_KEPT),
    ...complete.filter((n) => !n.small).slice(NIGHTS_KEPT),
  ];
}

/** The complete nights of one install that may go to make room, in the order they are chosen: small ones, then the oldest, never the newest two of either size. */
export function spare(nights: Night[]): Night[] {
  const ofSize = (small: boolean): Night[] =>
    nights
      .filter((n) => n.complete && n.small === small)
      .slice(NIGHTS_SPARED)
      .reverse();
  return [...ofSize(true), ...ofSize(false)];
}

/** As many of the `spare` nights as free `bytes`, the youngest first: while a lock keeps that one, none of them goes in vain. Null when all together are too few. */
export function enoughOf(spare: Night[], bytes: number): Night[] | null {
  const chosen: Night[] = [];
  let freed = 0;
  for (const night of spare) {
    if (freed >= bytes) break;
    chosen.push(night);
    freed += night.bytes;
  }
  return freed >= bytes ? chosen.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime()) : null;
}

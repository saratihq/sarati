import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { errorMessage } from '../common/error-message';
import type { BackupReport } from '../mail/templates/backup';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Nights begin at 03:00 UTC. */
const NIGHT_BEGINS_MS = 3 * HOUR_MS;
/** For a night's copy, and for the trial restore of one. */
const TRIES = 3;
const BETWEEN_TRIES_MS = HOUR_MS;
const BETWEEN_EMAILS_MS = 7 * DAY_MS;
const BETWEEN_TRIALS_MS = 7 * DAY_MS;
/** What Backblaze lets out free of charge each month, times what is stored. */
const FREE_DOWNLOADS = 3;

export type ProblemKind =
  'failing' | 'settings' | 'small' | 'other-install' | 'not-deleted' | 'trial' | 'maximum';

/** Something wrong that somebody is emailed about every week until it is over. */
export interface Problem {
  since: string;
  /** When the mail provider last took an email about it. */
  mailedAt: string | null;
  report: BackupReport;
}

/** What the backup remembers between two nights. It never says what is deleted: only the bucket's own list does. */
export interface BackupState {
  /** Names this install's folder in the bucket. */
  install: string;
  email: string | null;
  tries: { night: string; count: number; at: string } | null;
  lastError: string | null;
  lastGood: { at: string; folder: string } | null;
  /** The last trial restore that went well, the night last tried, and how many tries of it found nothing out yet. */
  trial: { wellAt: string | null; folder: string | null; unsettled: number };
  downloads: { month: string; bytes: number };
  problems: Partial<Record<ProblemKind, Problem>>;
  /** Emails that go out once. */
  notices: BackupReport[];
  /** A failure was emailed, so its end will be too. */
  owesAllClear: boolean;
  firstResultTold: boolean;
}

/** Where the backup keeps its state, and the service reads from when the last good night is. */
export const backupDir = (): string => process.env.BACKUP_STATE_DIR ?? '/data/backup';
export const statusFile = (): string => join(backupDir(), 'status.json');
const stateFile = (): string => join(backupDir(), 'state.json');

export const newState = (): BackupState => ({
  install: randomUUID(),
  email: null,
  tries: null,
  lastError: null,
  lastGood: null,
  trial: { wellAt: null, folder: null, unsettled: 0 },
  downloads: { month: '', bytes: 0 },
  problems: {},
  notices: [],
  owesAllClear: false,
  firstResultTold: false,
});

/** The state can't be read or written, so nothing can be remembered from one turn to the next. */
export class StateLost extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
    this.name = 'StateLost';
  }
}

export async function loadState(): Promise<BackupState> {
  let text: string;
  try {
    text = await readFile(stateFile(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return newState();
    throw new StateLost(err);
  }
  try {
    return { ...newState(), ...(JSON.parse(text) as Partial<BackupState>) };
  } catch {
    // Its nights then count as another install's: kept, and an email says so.
    return newState();
  }
}

/** Write the state, and what the service may know of it, each whole or not at all. */
export async function saveState(state: BackupState): Promise<void> {
  const status = { last_good: state.lastGood?.at ?? null, opens: !state.problems.trial };
  try {
    await replace(stateFile(), JSON.stringify(state), 0o600);
    await replace(statusFile(), JSON.stringify(status), 0o644);
  } catch (err) {
    throw new StateLost(err);
  }
}

/** Write `path` whole or not at all. */
export async function replace(path: string, content: string, mode: number): Promise<void> {
  await writeFile(`${path}.new`, content, { mode, flush: true });
  await rename(`${path}.new`, path);
}

/** The night `at` belongs to, by the date it began on. */
export const nightOf = (at: Date): string =>
  new Date(at.getTime() - NIGHT_BEGINS_MS).toISOString().split('T')[0]!;

/** Whether the night `now` belongs to began less than an hour ago. */
export const nightJustBegan = (now: Date): boolean =>
  now.getTime() - NIGHT_BEGINS_MS - Date.parse(nightOf(now)) < HOUR_MS;

/** When the next try is due: now or earlier means at once. */
export function nextTry(state: BackupState, now: Date): Date {
  const night = nightOf(now);
  const nextNight = new Date(Date.parse(night) + DAY_MS + NIGHT_BEGINS_MS);
  if (state.lastGood && nightOf(new Date(state.lastGood.at)) >= night) return nextNight;
  if (state.tries?.night !== night) return now;
  return state.tries.count >= TRIES ? nextNight : new Date(Date.parse(state.tries.at) + BETWEEN_TRIES_MS);
}

export function countTry(state: BackupState, now: Date): void {
  const night = nightOf(now);
  const count = state.tries?.night === night ? state.tries.count + 1 : 1;
  state.tries = { night, count, at: now.toISOString() };
}

/** Whether a night went by with all its tries and none that worked. */
export const outOfTries = (state: BackupState): boolean =>
  state.tries !== null &&
  state.tries.count >= TRIES &&
  (state.lastGood === null || nightOf(new Date(state.lastGood.at)) < state.tries.night);

export function raise(state: BackupState, kind: ProblemKind, report: BackupReport, now: Date): void {
  const known = state.problems[kind];
  state.problems[kind] = {
    since: known?.since ?? now.toISOString(),
    mailedAt: known?.mailedAt ?? null,
    report,
  };
}

/** Whether an email about `problem` is due: none was taken yet, or the last one a week ago. */
export const emailDue = (problem: Problem, now: Date): boolean =>
  problem.mailedAt === null || now.getTime() - Date.parse(problem.mailedAt) >= BETWEEN_EMAILS_MS;

/** Whether the newest night is due a trial restore: the first ever, or a week after the last that went well, and the same night again only while a try of it found nothing out. */
export const trialDue = (state: BackupState, now: Date): boolean =>
  state.lastGood !== null &&
  (state.trial.folder !== state.lastGood.folder || state.trial.unsettled > 0) &&
  (state.trial.wellAt === null || now.getTime() - Date.parse(state.trial.wellAt) >= BETWEEN_TRIALS_MS);

export function beginTrial(state: BackupState, folder: string): void {
  if (state.trial.folder !== folder) state.trial = { ...state.trial, folder, unsettled: 0 };
}

/** Count a trial restore that failed without a finding about the copy; answers whether that was the last try of this night. */
export function countUnsettled(state: BackupState): boolean {
  const unsettled = state.trial.unsettled + 1;
  state.trial.unsettled = unsettled < TRIES ? unsettled : 0;
  return unsettled >= TRIES;
}

const monthOf = (now: Date): string => now.toISOString().split('-', 2).join('-');

const downloadedIn = (state: BackupState, now: Date): number =>
  state.downloads.month === monthOf(now) ? state.downloads.bytes : 0;

/** Whether downloading `bytes` more this month stays free while the bucket holds `stored`. */
export const downloadIsFree = (state: BackupState, bytes: number, stored: number, now: Date): boolean =>
  downloadedIn(state, now) + bytes <= FREE_DOWNLOADS * stored;

export function countDownload(state: BackupState, bytes: number, now: Date): void {
  state.downloads = { month: monthOf(now), bytes: downloadedIn(state, now) + bytes };
}

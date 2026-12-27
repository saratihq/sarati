import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Client } from 'pg';

import { errorMessage } from '../common/error-message';
import {
  allClearReport,
  failingReport,
  firstResultReport,
  lockedOutReport,
  settingsReport,
  stateReport,
  trialReport,
} from '../mail/templates/backup';
import { parseRecipient } from '../mail/recipient';
import { BackupStorage } from './backup-storage';
import { BadCopy } from './copy';
import { type Counts, countsOf, lossOf, openDatabase, schemaIsStill } from './database';
import { sendDue, senderOf } from './emails';
import { makeNight, type NightKeys } from './night';
import { bytesOf, type Night, nightsIn } from './nights';
import { Restic, ResticFailed } from './restic';
import { type BackupSettings, readSettings } from './settings';
import {
  type BackupState,
  beginTrial,
  countDownload,
  countTry,
  countUnsettled,
  downloadIsFree,
  loadState,
  newState,
  nextTry,
  nightJustBegan,
  outOfTries,
  raise,
  saveState,
  StateLost,
  trialDue,
} from './state';
import { NoRoom, removeLeftovers, tryNight } from './trial';

const HOUR_S = 3_600;
const TRY_LIMIT_MS = 2 * HOUR_S * 1_000;
const TRIAL_LIMIT_MS = HOUR_S * 1_000;
const MIGRATIONS = join(__dirname, '../../db/migrations');

export type Env = Record<string, string | undefined>;
type Log = (line: string) => void;

/** Run `work` with a signal that aborts after `ms`, whose reason names `what` took too long. */
async function within<T>(what: string, ms: number, work: (limit: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(
    () => limit.abort(new Error(`${what} took longer than ${ms / HOUR_S / 1_000} h and was ended`)),
    ms,
  );
  try {
    return await work(limit.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Do whatever is due: tonight's copy, a trial restore, emails. Answers in how many seconds to look again, an hour at most. */
export async function takeTurn(env: Env, log: Log, now = new Date()): Promise<number> {
  try {
    return await turnOf(env, log, now);
  } catch (err) {
    if (!(err instanceof StateLost)) throw err;
    log(`${err.message}.`);
    // Nothing can be noted down, so only the clock keeps this from being told every hour.
    const email = parseRecipient(env.SARATI_BACKUP_EMAIL ?? '');
    if (nightJustBegan(now))
      await senderOf({ ...newState(), email }, env, log)(stateReport(`${err.message}.`), null);
    return HOUR_S;
  }
}

/** Say that a check or another backup has kept this one from starting for hours. Whoever holds the lock may be writing the state, so it is only read. */
export async function tellLockedOut(env: Env, log: Log): Promise<void> {
  const state = await loadState().catch(newState);
  const report = lockedOutReport(lastGoodOf(state));
  log(report.paragraphs[0]!);
  const email = parseRecipient(env.SARATI_BACKUP_EMAIL ?? '') ?? state.email;
  await senderOf({ ...newState(), email }, env, log)(report, null);
}

async function turnOf(env: Env, log: Log, now: Date): Promise<number> {
  await removeLeftovers();
  const state = await loadState();
  const settings = settingsOf(state, env, now);
  await saveState(state);

  if (settings) {
    if (nextTry(state, now) <= now) await tryTonight(state, settings, env, now, log);
    if (outOfTries(state)) raise(state, 'failing', failingReport(lastGoodOf(state), state.lastError), now);
    if (trialDue(state, now)) await tryNewest(state, settings, now, log);
    await saveState(state);
  }
  await sendDue(state, env, now, log);

  const next = settings ? nextTry(state, now).getTime() - Date.now() : HOUR_S * 1_000;
  return next <= 0 ? HOUR_S : Math.min(HOUR_S, Math.ceil(next / 1_000));
}

const lastGoodOf = (state: BackupState): Date | null => (state.lastGood ? new Date(state.lastGood.at) : null);

function settingsOf(state: BackupState, env: Env, now: Date): BackupSettings | null {
  const { settings, wrong } = readSettings(env);
  state.email = settings?.email ?? parseRecipient(env.SARATI_BACKUP_EMAIL ?? '') ?? state.email;
  if (settings) {
    state.owesAllClear ||= Boolean(state.problems.settings?.mailedAt);
    delete state.problems.settings;
  } else {
    raise(state, 'settings', settingsReport(lastGoodOf(state), wrong), now);
  }
  return settings;
}

async function tryTonight(
  state: BackupState,
  settings: BackupSettings,
  env: Env,
  now: Date,
  log: Log,
): Promise<void> {
  const before = state.tries;
  countTry(state, now);
  state.lastError = null;
  await saveState(state);
  let db: Client | undefined;
  try {
    const databaseUrl = env.DATABASE_URL ?? '';
    db = await openDatabase(databaseUrl);
    const lost = lossOf(db);
    if (!(await schemaIsStill(db))) throw new Error('Sarati is starting and goes first');
    if ((await countsOf(db)).accounts === 0) {
      if (state.lastGood) throw new Error('the database holds no account any more');
      state.tries = before;
      return;
    }
    const work = { state, settings, db, databaseUrl, keys: keysOf(env, state), log };
    const made = await within('the try', TRY_LIMIT_MS, (timeUp) => {
      const limit = AbortSignal.any([timeUp, lost]);
      const storage = new BackupStorage(settings.to, settings.keyId, settings.key, limit);
      return makeNight({ ...work, storage, limit }, now);
    });
    itWorked(state, made);
  } catch (err) {
    state.lastError = errorMessage(err);
    log(`try ${state.tries!.count} for the night of ${state.tries!.night} failed: ${state.lastError}.`);
  } finally {
    await db?.end().catch(() => undefined);
    await saveState(state);
  }
}

function itWorked(state: BackupState, made: Night): void {
  state.lastGood = { at: made.startedAt.toISOString(), folder: made.folder };
  state.lastError = null;
  if (state.owesAllClear || state.problems.failing?.mailedAt)
    state.notices.push(allClearReport(made.startedAt));
  state.owesAllClear = false;
  delete state.problems.failing;
}

function keysOf(env: Env, state: BackupState): NightKeys {
  const { SECRET_KEY, FERNET_KEY } = env;
  if (!SECRET_KEY || !FERNET_KEY) throw new Error('SECRET_KEY or FERNET_KEY is not set');
  const newestMigration = readdirSync(MIGRATIONS).sort().at(-1) ?? '';
  const version = env.SARATI_IMAGE_VERSION || 'unknown';
  return { SECRET_KEY, FERNET_KEY, version, newestMigration, install: state.install };
}

/** The newest complete night of this install, and what the bucket holds in all. */
export async function newestNight(
  settings: BackupSettings,
  install: string,
): Promise<{ night: Night | undefined; stored: number }> {
  const versions = await within('listing the bucket', TRIAL_LIMIT_MS, (limit) =>
    new BackupStorage(settings.to, settings.keyId, settings.key, limit).versions(),
  );
  const night = nightsIn(versions, new Date()).find((n) => n.install === install && n.complete);
  return { night, stored: bytesOf(versions) };
}

/** Restore `night` with the passphrase in `settings`, counting its download. */
export async function restoreOnTrial(
  state: BackupState,
  settings: BackupSettings,
  night: Night,
): Promise<Counts> {
  countDownload(state, night.bytes, new Date());
  await saveState(state);
  return within('the trial restore', TRIAL_LIMIT_MS, (limit) =>
    tryNight(new Restic(settings, night.folder, limit), limit),
  );
}

/** What a trial restore found, as the log, the emails and `sarati-check-backup` say it. */
export const wholeCopy = ({ accounts, workflows, versions }: Counts): string =>
  `Restored into a database of its own, it holds everything that was counted when it was made (accounts: ${accounts}, workflows: ${workflows}, versions: ${versions}).`;

/** Whether `err` says something about the copy itself, rather than about the storage or the server just now. */
const settled = (err: unknown): boolean =>
  err instanceof BadCopy || (err instanceof ResticFailed && err.wrongPassphrase);

function tellOfTrial(state: BackupState, night: Date, err: unknown, now: Date): void {
  state.trial.unsettled = 0;
  raise(state, 'trial', trialReport(night, `${errorMessage(err)}.`), now);
}

async function tryNewest(state: BackupState, settings: BackupSettings, now: Date, log: Log): Promise<void> {
  const at = lastGoodOf(state)!;
  beginTrial(state, state.lastGood!.folder);
  let found: string | null = null;
  let bytes = 0;
  try {
    const { night, stored } = await newestNight(settings, state.install);
    if (!night) throw new BadCopy('the bucket no longer lists it');
    bytes = night.bytes;
    if (!downloadIsFree(state, bytes, stored, now)) {
      state.trial.unsettled = 0;
      log(`${night.folder} was not tried out: this month's free downloads are used up.`);
      return;
    }
    found = wholeCopy(await restoreOnTrial(state, settings, night));
    log(`${night.folder} was tried out. ${found}`);
    state.trial.wellAt = now.toISOString();
    delete state.problems.trial;
  } catch (err) {
    if (err instanceof StateLost) throw err;
    log(`the trial restore of ${state.trial.folder} didn't work: ${errorMessage(err)}.`);
    if (!(err instanceof NoRoom)) {
      if (settled(err) || countUnsettled(state)) tellOfTrial(state, at, err, now);
      return;
    }
  }
  state.trial.unsettled = 0;
  if (state.firstResultTold) return;
  state.notices.push(firstResultReport(at, bytes, found));
  state.firstResultTold = true;
}

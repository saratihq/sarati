import { readdirSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { DataSource } from 'typeorm';

import { errorMessage } from '../common/error-message';
import { RuntimeRunStepEntity } from '../database/entities/runtime-run.entity';
import { sizeOf as inWords } from '../mail/templates/backup';
import { moment } from '../mail/templates/workflow-failed';
import { BackupStorage } from './backup-storage';
import { BadCopy, type Copy, dataIn, hasRoom, loadCopy, readCopy, withCluster } from './copy';
import { openDatabase } from './database';
import { type FromNow, startFromNow } from './from-now';
import { type Night, nightsIn } from './nights';
import { lastWords, runProgram } from './program';
import { Restic, ResticFailed } from './restic';
import { type BackupSettings, readSettings } from './settings';
import { newState, replace } from './state';

const SERVICE = join(__dirname, '../..');
const LIMIT_MS = 6 * 60 * 60_000;
/** How often one night is downloaded for the same setting: a platform that starts the container again and again would use up a month's free downloads. */
const DOWNLOADS = 3;
const DATABASE = 'sarati';

const STOP_THE_OTHER =
  "Stop the other Sarati first, for good: two made from one database run every schedule twice and delete each other's app triggers.";

type Env = Record<string, string | undefined>;
type Log = (line: string) => void;

/** Why nothing is restored, as the log says it. */
export class Refused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'Refused';
  }
}

/** What a finished restore leaves on the volume: the setting as it was typed, and the night it brought back. */
export interface Restored {
  asked: string;
  folder: string;
  restoredAt: string;
}

/** Where a restore works, and what docker/all-in-one/restore.sh found on the volume. */
export interface Volume {
  /** Holds everything until it is ready, then `ready.json`, and how often a night was downloaded. */
  work: string;
  /** Where the last finished restore is noted down. */
  record: string;
  /** The database the volume holds already. */
  database: string | null;
  /** The keys it holds already. */
  keys: string | null;
}

/** Get the night `SARATI_RESTORE` names ready in `volume.work`, whose files the start then moves into place; false when it was brought back before. Throws {@link Refused} with the volume as it was. */
export async function prepareRestore(env: Env, volume: Volume, log: Log): Promise<boolean> {
  const asked = env.SARATI_RESTORE?.trim() ?? '';
  const before = await readJson<Restored>(volume.record);
  if (before?.asked === asked && volume.database) {
    log(`${before.folder} is in place already. Remove SARATI_RESTORE and SARATI_ORIGINAL_IS_GONE.`);
    return false;
  }
  const settings = allowed(env, volume.database ?? volume.keys);
  const { night, others } = await listed(settings, asked);
  const limit = AbortSignal.timeout(LIMIT_MS);
  const restic = new Restic(settings, night.folder, limit);
  const copy = await opened(restic, night, others);
  assertFits(copy, env);
  if (!(await hasRoom(volume.work, copy.checked))) {
    throw new Refused(
      `the volume is too small for the copy, whose database is ${inWords(copy.checked.databaseBytes)}.`,
    );
  }
  await countDownload(volume.work, asked, night);

  log(
    `bringing back the copy from ${moment(night.startedAt)} (${night.folder}), made ${ago(night.startedAt)}. This takes a few minutes.`,
  );
  if (asked === 'latest') {
    log(
      'If there should be a newer one, end this start and look in the bucket: whoever has its key can delete copies.',
    );
  }
  log(STOP_THE_OTHER);
  const fresh = join(volume.work, 'new');
  await rm(fresh, { recursive: true, force: true });
  await mkdir(fresh, { mode: 0o700 });
  try {
    const done = await withCluster(
      { dir: fresh, encoding: copy.checked.encoding, keep: true },
      limit,
      (urlOf, socket) => fill(restic, copy, { dir: fresh, urlOf, socket }, limit),
    );
    for (const line of told(done)) log(line);
    const { SECRET_KEY, FERNET_KEY } = copy.keys;
    await replace(join(fresh, 'secrets.env'), `SECRET_KEY=${SECRET_KEY}\nFERNET_KEY=${FERNET_KEY}\n`, 0o600);
    await replace(
      join(fresh, 'state.json'),
      JSON.stringify({ ...newState(), install: night.install }),
      0o600,
    );
  } catch (err) {
    await rm(fresh, { recursive: true, force: true });
    throw new Refused(`${night.folder} could not be brought back: ${errorMessage(err)}.`);
  }
  const record: Restored = { asked, folder: night.folder, restoredAt: new Date().toISOString() };
  await replace(join(volume.work, 'ready.json'), JSON.stringify(record), 0o644);
  return true;
}

function allowed(env: Env, holds: string | null): BackupSettings {
  if (env.SARATI_ORIGINAL_IS_GONE?.trim() !== 'yes') {
    throw new Refused(
      `SARATI_RESTORE is set, but SARATI_ORIGINAL_IS_GONE is not "yes". ${STOP_THE_OTHER} Then set it to "yes".`,
    );
  }
  for (const name of ['DATABASE_URL', 'DBOS_SYSTEM_DATABASE_URL']) {
    if (env[name])
      throw new Refused(`a copy is only brought back into the bundled database, so remove ${name}.`);
  }
  const { settings, wrong } = readSettings(env);
  if (!settings) throw new Refused(`it needs the settings of the backups. ${wrong.join(' ')}`);
  if (holds) {
    throw new Refused(
      `the volume already holds a Sarati (${holds}). Attach a new, empty volume: nothing is ever written over.`,
    );
  }
  return settings;
}

async function listed(settings: BackupSettings, asked: string): Promise<{ night: Night; others: Night[] }> {
  const now = new Date();
  const { to, keyId, key } = settings;
  const storage = new BackupStorage(to, keyId, key, AbortSignal.timeout(LIMIT_MS));
  const versions = await storage.versions().catch((err: unknown) => {
    throw new Refused(`${errorMessage(err)}.`);
  });
  const nights = nightsIn(versions, now);
  const night = nightAsked(nights, asked);
  return { night, others: nights.filter((other) => other.complete && other !== night) };
}

/** The complete night `asked` names, by its folder or its time alone, or with `latest` the newest one, as long as there is no doubt which one is meant. */
export function nightAsked(nights: Night[], asked: string): Night {
  const complete = nights.filter((night) => night.complete);
  if (complete.length === 0) throw new Refused('the bucket holds no complete copy.');
  if (asked !== 'latest') {
    const named = complete.filter(({ folder }) => folder === asked || folder.endsWith(`/${asked}`));
    if (named.length === 1) return named[0]!;
    throw new Refused(`SARATI_RESTORE names no complete copy. ${choiceOf(complete)}`);
  }
  if (new Set(complete.map((night) => night.install)).size > 1) {
    throw new Refused(
      `the bucket holds the copies of more than one Sarati, so name one. ${choiceOf(complete)}`,
    );
  }
  const newest = complete[0]!;
  if (newest.small) {
    throw new Refused(
      `the newest copy is much smaller than those before it, so name the one you want. ${choiceOf(complete)}`,
    );
  }
  return newest;
}

const choiceOf = (nights: Night[]): string =>
  `There are:\n${nights.map((n) => `  ${n.folder}  ${moment(n.startedAt)}, ${inWords(n.bytes)}`).join('\n')}`;

async function opened(restic: Restic, night: Night, others: Night[]): Promise<Copy> {
  try {
    return await readCopy(restic);
  } catch (err) {
    if (err instanceof ResticFailed && err.wrongPassphrase) {
      throw new Refused(`SARATI_BACKUP_PASSPHRASE does not open ${night.folder}.`);
    }
    if (err instanceof BadCopy) {
      const next = others.length
        ? `Name another copy. ${choiceOf(others)}`
        : 'The bucket holds no other complete copy.';
      throw new Refused(`${night.folder} is not what it seems: ${err.message}. ${next}`);
    }
    throw new Refused(`${night.folder} can't be read: ${errorMessage(err)}.`);
  }
}

function assertFits({ keys }: Copy, env: Env): void {
  if (env.FERNET_KEY && env.FERNET_KEY !== keys.FERNET_KEY) {
    throw new Refused(
      'FERNET_KEY is set to another key than the one in the copy, which opens the logins stored in it. Remove FERNET_KEY, and Sarati takes the one from the copy.',
    );
  }
  if (!readdirSync(join(SERVICE, 'db/migrations')).includes(keys.newestMigration)) {
    throw new Refused(
      `the copy was made by a newer Sarati (${keys.version}). Start that version or a later one.`,
    );
  }
}

async function countDownload(work: string, asked: string, { folder }: Night): Promise<void> {
  const file = join(work, 'downloads.json');
  const before = await readJson<{ asked: string; folder: string; count: number }>(file);
  const count = before?.asked === asked && before.folder === folder ? before.count : 0;
  if (count >= DOWNLOADS) {
    const other = asked === folder ? folder.split('/')[1]! : folder;
    throw new Refused(
      `${folder} was downloaded ${DOWNLOADS} times and could not be brought back; the lines above and in the starts before say why. To try again, set SARATI_RESTORE to ${other}.`,
    );
  }
  await replace(file, JSON.stringify({ asked, folder, count: count + 1 }), 0o600);
}

async function fill(
  restic: Restic,
  copy: Copy,
  { dir, urlOf, socket }: { dir: string; urlOf: (database: string) => string; socket: string },
  limit: AbortSignal,
): Promise<FromNow> {
  const admin = await openDatabase(urlOf('postgres'));
  try {
    await admin.query(`CREATE DATABASE ${DATABASE}`);
  } finally {
    await admin.end();
  }
  await loadCopy(restic, copy, urlOf(DATABASE), limit);
  await migrate(urlOf(DATABASE), limit);
  return fromNow(socket, dataIn(dir));
}

/** Take the step "from now" in the database whose socket is in `socket` and whose files are in `data`, and in no other. */
export async function fromNow(socket: string, data: string): Promise<FromNow> {
  const db = await new DataSource({
    type: 'postgres',
    host: socket,
    username: DATABASE,
    database: DATABASE,
    entities: [RuntimeRunStepEntity],
  }).initialize();
  try {
    return await db.transaction((em) => {
      return startFromNow(em, data);
    });
  } finally {
    await db.destroy();
  }
}

async function migrate(url: string, limit: AbortSignal): Promise<void> {
  const env = { PATH: process.env.PATH ?? '', DATABASE_URL: url };
  const end = await runProgram('node', [join(SERVICE, 'scripts/migrate-db.mjs')], { env, limit });
  if (end.code !== 0) throw new Error(lastWords(end.stderr));
}

const many = (count: number, one: string, more = `${one}s`): string => `${count} ${count === 1 ? one : more}`;

const HOUR_MS = 60 * 60_000;

/** How long before `now` something was made, in hours for two days and in days after that. */
export function ago(at: Date, now = new Date()): string {
  const hours = Math.floor(Math.max(0, now.getTime() - at.getTime()) / HOUR_MS);
  if (hours === 0) return 'less than an hour ago';
  return hours < 48 ? `${many(hours, 'hour')} ago` : `${many(Math.floor(hours / 24), 'day')} ago`;
}

/** What the log says of the step "from now". It names runs and workflows by their ids alone. */
export function told(done: FromNow): string[] {
  const lines = [
    `everybody signs in again: ${many(done.sessions, 'session')} ended, ${many(done.keys, 'API key')} revoked, ${many(done.agents, 'assistant')} disconnected, ${many(done.invites, 'open invite')} deleted.`,
    `${many(done.triggers, 'trigger')} will be set up again from now. ${many(done.waitingEvents, 'event')} that waited to start a run ${done.waitingEvents === 1 ? 'was' : 'were'} deleted; the old Sarati may have run some of them.`,
    `${many(done.runs, 'run')} that ${done.runs === 1 ? 'was' : 'were'} going when the copy was made ended.`,
  ];
  if (done.approvals.length > 0) lines.push('nobody can decide these any more:');
  for (const { runId, workflowId, since } of done.approvals) {
    lines.push(`  run ${runId} of workflow ${workflowId ?? 'unknown'}, waiting since ${moment(since)}`);
  }
  return lines;
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

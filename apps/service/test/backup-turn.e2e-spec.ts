import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { Client } from 'pg';

import { backupHealth } from '../src/backup/health';
import { folderOf } from '../src/backup/nights';
import { type BackupState, loadState, newState, saveState } from '../src/backup/state';
import { takeTurn, tellLockedOut } from '../src/backup/turn';
import { MadeUpBucket } from './support/made-up-bucket';
import { type MailCatcher, startMailCatcher } from './support/mail-catcher';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const GB = 1e9;
const SCHEMA_LOCK = 7_270_361;
const at = (day: number, hour = 3, minute = 0): Date => new Date(Date.UTC(2027, 0, day, hour, minute));

/** Whole turns of the backup against a database, a bucket and a mail server of their own. Only restic isn't there: docker/check-backup.sh has it. */
describe('a turn of the nightly backup (e2e)', () => {
  let db: Client;
  let bucket: MadeUpBucket;
  let mail: MailCatcher;
  let dir: string;
  let env: Record<string, string>;
  let logged: string[];

  beforeAll(async () => {
    const DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: DATABASE_URL });
    await db.connect();
    bucket = new MadeUpBucket();
    env = {
      DATABASE_URL,
      SECRET_KEY: 'a-secret-key-of-this-test',
      FERNET_KEY: Buffer.alloc(32, 7).toString('base64url') + '=',
      FRONTEND_URL: 'http://localhost:8080',
      SARATI_BACKUP_TO: await bucket.listen(),
      SARATI_BACKUP_KEY_ID: 'key-id',
      SARATI_BACKUP_KEY: 'key',
      SARATI_BACKUP_PASSPHRASE: 'a passphrase of twenty or more',
      SARATI_BACKUP_EMAIL: 'owner@example.com',
      SARATI_BACKUP_MAX_GB: '9',
      SMTP_HOST: '127.0.0.1',
      EMAIL_FROM: 'sarati@example.com',
    };
  });
  afterAll(async () => {
    await db.end();
    await bucket.close();
  });

  beforeEach(async () => {
    await db.query('DELETE FROM users');
    await db.query(`INSERT INTO users (id, email, name) VALUES (gen_random_uuid(), 'a@example.com', 'A')`);
    Object.assign(bucket, { files: [], down: false, locked: () => false });
    mail = await startMailCatcher();
    env.SMTP_PORT = String(mail.port);
    dir = await mkdtemp(join(tmpdir(), 'sarati-turn-'));
    process.env.BACKUP_STATE_DIR = dir;
    logged = [];
  });
  afterEach(async () => {
    delete process.env.BACKUP_STATE_DIR;
    await mail.close();
    await rm(dir, { recursive: true, force: true });
  });

  const turn = (now: Date): Promise<number> => takeTurn(env, (line) => logged.push(line), now);
  const subjects = (): string[] => mail.messages.map((message) => message.subject);

  /** Puts a complete night of `size` bytes in the bucket. */
  function store(install: string, day: number, size: number): string {
    const folder = folderOf(install, at(day));
    const names = ['data/ab/abcd', ...['0', '1', '2'].map((n) => `snapshots/${n.repeat(64)}`)];
    for (const [i, name] of names.entries()) {
      bucket.files.push({ key: `${folder}/${name}`, size: i === 0 ? size : 0, storedAt: at(day) });
    }
    return folder;
  }
  const daysLeft = (): number[] =>
    bucket.files
      .filter((file) => file.key.includes('/data/') && !file.key.startsWith('other'))
      .map((file) => file.storedAt.getUTCDate());

  /** An install whose last good night was on `day`, tried out or not. */
  async function installed(day: number, triedOut = true): Promise<BackupState> {
    const state = newState();
    const folder = folderOf(state.install, at(day));
    state.lastGood = { at: at(day).toISOString(), folder };
    if (triedOut) state.trial = { wellAt: at(day).toISOString(), folder, unsettled: 0 };
    state.firstResultTold = true;
    await saveState(state);
    return state;
  }

  /** Runs `work` with `script` in restic's place. */
  async function withRestic(script: string, work: () => Promise<void>): Promise<void> {
    const path = process.env.PATH;
    await writeFile(join(dir, 'restic'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${dir}${delimiter}${path}`;
    try {
      await work();
    } finally {
      process.env.PATH = path;
    }
  }

  it('fails for a database that has lost its accounts, but not for one that never had any', async () => {
    await db.query('DELETE FROM users');
    await turn(at(10));
    expect([logged, (await loadState()).tries]).toEqual([[], null]);

    await installed(10);
    for (const hour of [3, 4, 5]) await turn(at(11, hour));
    expect(logged[0]).toMatch(/^try 1 .* failed: the database holds no account any more\.$/);
    expect(subjects()).toEqual(['Your Sarati backups are failing']);
  });

  it('gives way to a start that is changing the schema', async () => {
    await db.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK]);
    try {
      await turn(at(10));
    } finally {
      await db.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]);
    }
    expect(logged).toEqual(['try 1 for the night of 2027-01-10 failed: Sarati is starting and goes first.']);
  });

  it('ends its try once a start has ended its connection, even when restic does not notice', async () => {
    await withRestic('case " $* " in *" --stdin-from-command "*) exec sleep 600 ;; esac', async () => {
      const ending = turn(at(10));
      const ended = async (): Promise<boolean> => {
        const { rowCount } = await db.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE application_name = 'sarati-backup' AND datname = current_database()
              AND state = 'idle in transaction' AND query LIKE '%server_encoding%'`,
        );
        return rowCount === 1;
      };
      while (!(await ended())) await new Promise((resolve) => setTimeout(resolve, 20));
      await ending;
    });
    expect(logged).toEqual([
      expect.stringMatching(/^try 1 .* failed: the database connection was ended: Sarati started/),
    ]);
  });

  it('calls a copy bad only once it knows, or after three tries an hour apart', async () => {
    await installed(10, false);
    bucket.down = true;
    for (const hour of [4, 5]) {
      await turn(at(10, hour));
      expect(logged.pop()).toMatch(/the trial restore of .* didn't work: the storage could not be reached/);
      expect([subjects(), await backupHealth(at(10, hour).getTime())]).toEqual([[], 'ok']);
    }
    await turn(at(10, 6));
    expect(subjects()).toEqual(['A Sarati backup could not be opened']);
    expect(await backupHealth(at(10, 6).getTime())).toBe('failing');
    logged = [];
    await turn(at(10, 7));
    expect(logged).toEqual([]);

    mail.messages.length = 0;
    bucket.down = false;
    await installed(10, false);
    await turn(at(10, 4));
    expect(mail.messages[0]!.text).toContain('the bucket no longer lists it');
  });

  it('writes the name of a night into it, and calls one bad at once that was made under another name', async () => {
    const kept = join(dir, 'kept.json');
    const script = `case " $* " in
      *" --stdin-filename keys.json "*) cat > '${kept}' ;;
      *" --stdin-from-command "*) exit 1 ;;
      *" /checked.json "*) echo '{}' ;;
      *" /keys.json "*) cat '${kept}' ;;
    esac`;
    await withRestic(script, async () => {
      const { install } = await installed(9);
      await turn(at(10));
      expect(JSON.parse(await readFile(kept, 'utf8'))).toMatchObject({ folder: folderOf(install, at(10)) });

      const later = await installed(12, false);
      const listedAs = store(later.install, 12, GB);
      mail.messages.length = 0;
      await turn(at(12, 4));
      expect(subjects()).toEqual(['A Sarati backup could not be opened']);
      expect(mail.messages[0]!.text.replace(/\s+/g, ' ')).toContain(
        `the bucket lists it as ${listedAs}, but it was made as ${folderOf(install, at(10))}: somebody with the key of the bucket has renamed it.`,
      );
    });
  });

  it('counts a deleted night once when it makes room', async () => {
    const { install } = await installed(9);
    for (let day = 1; day <= 9; day += 1) store(install, day, GB);
    bucket.files.push({ key: 'other/file', size: 2 * GB, storedAt: at(1) });
    await turn(at(20));
    expect(daysLeft()).toEqual([5, 6, 7, 8, 9]);
    expect((await loadState()).lastError).not.toContain('over the maximum');
  });

  it('deletes no night to make room when the new one would not fit even then', async () => {
    const { install } = await installed(7);
    for (let day = 1; day <= 7; day += 1) store(install, day, GB);
    env.SARATI_BACKUP_MAX_GB = '2';
    await turn(at(8));
    expect((await loadState()).lastError).toContain('over the maximum of 2.0 GB');
    expect(daysLeft()).toEqual([1, 2, 3, 4, 5, 6, 7]);

    // Four would have to go, and the lock still keeps the fourth.
    env.SARATI_BACKUP_MAX_GB = '5';
    bucket.locked = (file) => file.storedAt >= at(4);
    await turn(at(8, 4));
    env.SARATI_BACKUP_MAX_GB = '9';
    expect((await loadState()).lastError).toContain('over the maximum of 5.0 GB');
    expect(daysLeft()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('tells that a check keeps it from starting, and leaves the state to whoever holds it', async () => {
    await installed(10);
    const before = await loadState();
    await tellLockedOut(env, (line) => logged.push(line));
    expect(logged).toEqual([
      expect.stringMatching(/^A check of a backup, or an earlier backup, has been running for more/),
    ]);
    expect(subjects()).toEqual(['Your Sarati backups have stopped']);
    expect(mail.messages[0]!.text).toContain('Restart Sarati');
    expect(await loadState()).toEqual(before);
  });

  it('tells once a night that it cannot write its state, and makes no copy meanwhile', async () => {
    await installed(10);
    await mkdir(join(dir, 'state.json.new'));
    expect(await turn(at(11, 3, 20))).toBe(3_600);
    expect(await turn(at(11, 4, 20))).toBe(3_600);
    expect(subjects()).toEqual(['Your Sarati backups have stopped']);
    expect(mail.messages[0]!.text).toContain('EISDIR');
    expect(logged.filter((line) => line.startsWith('try'))).toEqual([]);
  });
});

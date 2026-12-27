import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { ago, prepareRestore, type Volume } from '../src/backup/restore';
import { MadeUpBucket } from './support/made-up-bucket';

const FERNET_KEY = Buffer.alloc(32, 7).toString('base64url') + '=';

/** A restore up to the moment it makes a database, against a bucket of its own and a stand-in restic. What comes after is in docker/check-backup.sh. */
describe('getting a nightly copy ready (e2e)', () => {
  const install = randomUUID();
  const folder = `${install}/20270108T030000Z`;
  let bucket: MadeUpBucket;
  let dir: string;
  let env: Record<string, string>;
  let volume: Volume;
  let logged: string[];
  let path: string | undefined;

  beforeAll(async () => {
    bucket = new MadeUpBucket();
    env = {
      SARATI_RESTORE: 'latest',
      SARATI_ORIGINAL_IS_GONE: 'yes',
      SARATI_BACKUP_TO: await bucket.listen(),
      SARATI_BACKUP_KEY_ID: 'key-id',
      SARATI_BACKUP_KEY: 'key',
      SARATI_BACKUP_PASSPHRASE: 'a passphrase of twenty or more',
      SARATI_BACKUP_EMAIL: 'owner@example.com',
    };
  });
  afterAll(() => bucket.close());

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sarati-restore-'));
    const [work, bin] = [join(dir, 'work'), join(dir, 'bin')];
    await mkdir(work);
    await mkdir(bin);
    volume = { work, record: join(dir, 'restored.json'), database: null, keys: null };
    logged = [];
    bucket.down = false;
    bucket.files = ['data/ab/abcd', ...['0', '1', '2'].map((n) => `snapshots/${n.repeat(64)}`)].map(
      (name) => ({ key: `${folder}/${name}`, size: 40e6, storedAt: new Date('2027-01-08T03:00:00Z') }),
    );
    await holds({});
    await writeFile(join(bin, 'initdb'), '#!/bin/sh\necho "initdb: error: made up" >&2\nexit 1\n', {
      mode: 0o755,
    });
    path = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${path}`;
  });
  afterEach(async () => {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  });

  /** What the stand-in restic reads from the night. */
  async function holds(over: { keys?: object; checked?: object }): Promise<void> {
    const newestMigration = (await readdir(join(__dirname, '../db/migrations'))).sort().at(-1);
    const keys = { SECRET_KEY: 's', FERNET_KEY, version: '9.9.9', newestMigration, folder, ...over.keys };
    const checked = { accounts: 1, databaseBytes: 1e6, encoding: 'UTF8', ...over.checked };
    await writeFile(join(dir, 'keys.json'), JSON.stringify(keys));
    await writeFile(join(dir, 'checked.json'), JSON.stringify(checked));
    const script = `#!/bin/sh
case " $* " in
  *" /keys.json "*) cat '${dir}/keys.json' ;;
  *" /checked.json "*) cat '${dir}/checked.json' ;;
  *) exit 9 ;;
esac
`;
    await restic(script);
  }
  const restic = (script: string): Promise<void> =>
    writeFile(join(dir, 'bin/restic'), script, { mode: 0o755 });
  const prepare = (over: Record<string, string> = {}): Promise<boolean> =>
    prepareRestore({ ...env, ...over }, volume, (line) => logged.push(line));

  it.each([
    [{ SARATI_ORIGINAL_IS_GONE: '' }, 'Stop the other Sarati first, for good'],
    [{ DATABASE_URL: 'postgresql://elsewhere/sarati' }, 'so remove DATABASE_URL.'],
    [{ DBOS_SYSTEM_DATABASE_URL: 'postgresql://elsewhere/dbos' }, 'so remove DBOS_SYSTEM_DATABASE_URL.'],
    [{ SARATI_BACKUP_PASSPHRASE: '' }, 'it needs the settings of the backups. SARATI_BACKUP_PASSPHRASE is'],
    [{ SARATI_RESTORE: '20270101T030000Z' }, 'names no complete copy'],
    [{ FERNET_KEY: Buffer.alloc(32, 8).toString('base64url') + '=' }, 'FERNET_KEY is set to another key'],
  ])('refuses %j before it touches anything', async (over, reason) => {
    await expect(prepare(over)).rejects.toThrow(reason);
    expect([logged, await readdir(volume.work)]).toEqual([[], []]);
  });

  it('refuses a volume that holds a Sarati, and one too small for the copy', async () => {
    volume.keys = '/data/secrets.env';
    await expect(prepare()).rejects.toThrow(
      'already holds a Sarati (/data/secrets.env). Attach a new, empty',
    );
    volume.database = '/data/postgres';
    await expect(prepare()).rejects.toThrow('already holds a Sarati (/data/postgres). Attach a new, empty');
    volume.database = volume.keys = null;
    await holds({ checked: { databaseBytes: 1e18 } });
    await expect(prepare()).rejects.toThrow('the volume is too small for the copy');
    expect(await readdir(volume.work)).toEqual([]);
  });

  it('refuses a copy of a newer Sarati, one its passphrase does not open, and a storage that is down', async () => {
    await holds({ keys: { newestMigration: '999_later.sql' } });
    await expect(prepare()).rejects.toThrow('made by a newer Sarati (9.9.9)');
    await restic('#!/bin/sh\necho "Fatal: wrong password or no key found" >&2\nexit 12\n');
    await expect(prepare()).rejects.toThrow(`SARATI_BACKUP_PASSPHRASE does not open ${folder}`);
    await restic('#!/bin/sh\necho "Fatal: made up" >&2\nexit 1\n');
    await expect(prepare()).rejects.toThrow(/can't be read: .*Fatal: made up/);
    bucket.down = true;
    await expect(prepare()).rejects.toThrow('the storage could not be reached');
    expect(await readdir(volume.work)).toEqual([]);
  });

  it.each(['20261220T030000Z', 'another install'])(
    'refuses a copy put under the name of another one, made as %s, whether it is the newest or named by hand',
    async (made) => {
      const other = made === 'another install' ? `${randomUUID()}/20270108T030000Z` : `${install}/${made}`;
      await holds({ keys: { folder: other } });
      for (const asked of ['latest', folder]) {
        await expect(prepare({ SARATI_RESTORE: asked })).rejects.toThrow(
          `${folder} is not what it seems: the bucket lists it as ${folder}, but it was made as ${other}: somebody with the key of the bucket has renamed it. The bucket holds no other complete copy.`,
        );
      }
      const older = `${install}/20270107T030000Z`;
      bucket.files.push(...bucket.files.map((file) => ({ ...file, key: file.key.replace(folder, older) })));
      await expect(prepare()).rejects.toThrow(
        `has renamed it. Name another copy. There are:\n  ${older}  Thursday 7 January, 03:00 UTC, 160 MB`,
      );
      expect([logged, await readdir(volume.work)]).toEqual([[], []]);
    },
  );

  it('downloads one night three times at most, and leaves nothing but that count', async () => {
    for (let i = 0; i < 3; i += 1) {
      await expect(prepare({ FERNET_KEY })).rejects.toThrow(`${folder} could not be brought back: `);
      expect(await readdir(volume.work)).toEqual(['downloads.json']);
    }
    expect(logged.slice(0, 3)).toEqual([
      `bringing back the copy from Friday 8 January, 03:00 UTC (${folder}), made ${ago(new Date('2027-01-08T03:00:00Z'))}. This takes a few minutes.`,
      expect.stringMatching(/^If there should be a newer one, end this start/),
      expect.stringMatching(/^Stop the other Sarati first/),
    ]);
    await expect(prepare()).rejects.toThrow(
      `was downloaded 3 times and could not be brought back; the lines above and in the starts before say why. To try again, set SARATI_RESTORE to ${folder}.`,
    );
    await expect(prepare({ SARATI_RESTORE: folder })).rejects.toThrow('initdb');
    expect(JSON.parse(await readFile(join(volume.work, 'downloads.json'), 'utf8'))).toMatchObject({
      count: 1,
    });
  });

  it('does nothing for a night brought back before, whatever the storage does', async () => {
    await writeFile(volume.record, JSON.stringify({ asked: 'latest', folder, restoredAt: 'then' }));
    volume.database = '/data/postgres';
    bucket.down = true;
    expect(await prepare({ SARATI_ORIGINAL_IS_GONE: '' })).toBe(false);
    expect(logged).toEqual([
      `${folder} is in place already. Remove SARATI_RESTORE and SARATI_ORIGINAL_IS_GONE.`,
    ]);
  });

  it('believes no note about a night brought back before once its database is gone', async () => {
    await writeFile(volume.record, JSON.stringify({ asked: 'latest', folder, restoredAt: 'then' }));
    volume.keys = '/data/secrets.env';
    await expect(prepare()).rejects.toThrow('already holds a Sarati (/data/secrets.env)');
    volume.keys = null;
    await expect(prepare()).rejects.toThrow(`${folder} could not be brought back: initdb`);
  });

  it('gives the Postgres of every start a socket of its own, which one left over from an earlier start cannot delete', async () => {
    const script = `#!/bin/sh\nprintf '%s\\n' "$@" | sed -n 's/^unix_socket_directories=//p' >> '${dir}/sockets'\nexit 1\n`;
    await writeFile(join(dir, 'bin/postgres'), script, { mode: 0o755 });
    await writeFile(join(dir, 'bin/initdb'), '#!/bin/sh\n', { mode: 0o755 });
    for (let i = 0; i < 2; i += 1) await expect(prepare()).rejects.toThrow('could not be brought back');
    const sockets = (await readFile(join(dir, 'sockets'), 'utf8')).trim().split('\n');
    expect([sockets.length, new Set(sockets).size]).toEqual([2, 2]);
    expect(sockets.map((socket) => dirname(socket))).toEqual(Array(2).fill(join(volume.work, 'new')));
  });
});

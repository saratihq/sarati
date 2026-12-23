import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { fileIn, lastReleaseWithout } from './support/earlier-build';
import { THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M077 = 'apps/service/db/migrations/077_event_text_whole.sql';
const BEFORE_077 = lastReleaseWithout(M077);

/** The start-up check that 077 ran. */
const CANARY = CANARIES.find(({ migration }) => M077.endsWith(migration))!.probe;

/** What a row's JSON says, as an earlier release wrote it, and what it says once repaired; the same where nothing is broken. */
const TEXTS: Array<[string, string, string]> = [
  ['half an emoji', String.raw`{"name":"cut \ud83d"}`, '{"name":"cut �"}'],
  ['the other half', String.raw`{"name":"\ude00 cut"}`, '{"name":"� cut"}'],
  ['both, the wrong way round', String.raw`{"name":"\ude00\ud83d"}`, '{"name":"��"}'],
  [
    'a half before a whole one',
    String.raw`{"name":"\ud83d\ud83d\ude00"}`,
    String.raw`{"name":"�\ud83d\ude00"}`,
  ],
  ['two NULs', String.raw`{"name":"a\u0000\u0000b"}`, '{"name":"a��b"}'],
  ['in capitals', String.raw`{"name":"\uD83D"}`, '{"name":"�"}'],
  ['behind an escaped backslash', String.raw`{"name":"\\\ud83d"}`, String.raw`{"name":"\\�"}`],
  [
    'a half after its first as plain text',
    String.raw`{"name":"\\ud83d\ude00"}`,
    String.raw`{"name":"\\ud83d�"}`,
  ],
  ['in a key, further in', String.raw`{"a":[{"\ud83d":"\u0000"}]}`, '{"a":[{"�":"�"}]}'],
  ['the six characters as plain text', String.raw`{"name":"\\ud83d"}`, String.raw`{"name":"\\ud83d"}`],
  ['a whole emoji, escaped', String.raw`{"name":"\ud83d\ude00"}`, String.raw`{"name":"\ud83d\ude00"}`],
  ['another control character', String.raw`{"name":"\u0001"}`, String.raw`{"name":"\u0001"}`],
];

describe(`upgrading from ${BEFORE_077.tag}, which stored text cut inside an emoji as it came (e2e)`, () => {
  let db: Client;
  let url = '';
  const events = TEXTS.map(() => randomUUID());

  const upgrade = () =>
    promisify(execFile)(process.execPath, ['scripts/migrate-db.mjs'], {
      cwd: THIS_SERVICE,
      env: { PATH: process.env.PATH, DATABASE_URL: url },
    });
  const versionsOfRows = async (): Promise<unknown[]> =>
    (await db.query(`SELECT id, xmin::text FROM domain_events ORDER BY id`)).rows;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sarati-schema-'));
    const schema = join(dir, 'schema.sql');
    writeFileSync(schema, fileIn(BEFORE_077, 'apps/service/db/schema.sql'));
    url = await createE2eDatabase(ADMIN_URL, schema);
    rmSync(dir, { recursive: true });
    db = new Client({ connectionString: url });
    await db.connect();
    for (const [i, [what, text]] of TEXTS.entries()) {
      await db.query(
        `INSERT INTO domain_events (id, actor_type, type, payload, created_at) VALUES ($1, 'user', $2, $3::json, now())`,
        [events[i], what, text],
      );
    }
  }, 60_000);

  afterAll(() => db.end());

  it('goes through, repairs what no query could read and nothing else, and changes nothing the second time', async () => {
    expect((await db.query(CANARY)).rowCount).toBe(0);
    await upgrade();
    expect((await db.query(CANARY)).rowCount).toBe(1);
    const { rows } = await db.query<{ type: string; text: string }>(
      `SELECT type, payload::text AS text FROM domain_events WHERE id = ANY($1::uuid[])`,
      [events],
    );
    expect(Object.fromEntries(rows.map((row) => [row.type, row.text]))).toEqual(
      Object.fromEntries(TEXTS.map(([what, , repaired]) => [what, repaired])),
    );
    await db.query(`SELECT payload::jsonb FROM domain_events`);

    const before = await versionsOfRows();
    await upgrade();
    expect(await versionsOfRows()).toEqual(before);
  }, 60_000);

  it('the start-up check looks for just what 077 repairs', () => {
    const migration = readFileSync(
      join(THIS_SERVICE, 'db', 'migrations', '077_event_text_whole.sql'),
      'utf8',
    );
    const [, first, second] = /broken CONSTANT text := '(.+)'\s+\|\| '(.+)';/.exec(migration)!;
    expect(CANARY).toContain(`'${first}${second}'`);
  });
});

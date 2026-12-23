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

/** So many in one text that a repair which looks back from each of them takes minutes. */
const MANY = 100_000;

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
  ['very many', `{"name":"${String.raw`\ud83d`.repeat(MANY)}"}`, `{"name":"${'�'.repeat(MANY)}"}`],
  ['another control character', String.raw`{"name":"\u0001"}`, String.raw`{"name":"\u0001"}`],
];

/** What a trigger keeps, half an emoji in it: a webhook's registration in its settings, a poll in the id of an event it has seen. */
const REGISTERED = `{"webhookUrl":"https://e2e.example/hook","registration":{"subscriptionId":"1"},"props":{"q":"${String.raw`\ud83d`.repeat(MANY)}"}}`;
const SEEN = String.raw`["id:cut \ud83d","id:\u0000"]`;

/** A server set up without a locale makes its databases in SQL_ASCII, which knows no character by its number. */
const ENCODINGS = [
  ['UTF8', '', ''],
  [
    'SQL_ASCII',
    `ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`,
    String.raw`WHERE payload::text !~ '\\ud83d\\ude00'`,
  ],
] as const;

describe.each(ENCODINGS)(
  `upgrading from ${BEFORE_077.tag}, which stored text cut inside an emoji as it came, in a %s database (e2e)`,
  (_encoding, options, readable) => {
    let db: Client;
    let url = '';
    const [workflow, review, events] = [randomUUID(), randomUUID(), TEXTS.map(() => randomUUID())];
    const cut = 'cut \ud83d';
    const tested = {
      verdict: 'red',
      tested_at: '2026-12-20T10:00:00.000Z',
      source_version_id: randomUUID(),
      target_version_id: randomUUID(),
      base: { run_id: 'before', status: 'completed', error: null },
      head: { run_id: 'after', status: 'error', error: cut },
      regression: { changed: [{ node_id: 'code', path: 'msg', before: 'whole 😀', after: cut }] },
      many: '\0'.repeat(MANY),
    };
    const whole = { ...tested, head: { ...tested.head, error: 'cut �' }, many: '�'.repeat(MANY) };
    whole.regression = { changed: [{ ...tested.regression.changed[0]!, after: 'cut �' }] };

    const upgrade = () =>
      promisify(execFile)(process.execPath, ['scripts/migrate-db.mjs'], {
        cwd: THIS_SERVICE,
        env: { PATH: process.env.PATH, DATABASE_URL: url },
      });
    const versionsOfRows = async (): Promise<unknown[]> =>
      (
        await db.query(
          `SELECT id::text, xmin::text FROM domain_events UNION ALL SELECT id::text, xmin::text FROM workflow_reviews
         UNION ALL SELECT id::text, xmin::text FROM review_test_results
         UNION ALL SELECT activation_id::text || key, xmin::text FROM runtime_activation_store ORDER BY 1`,
        )
      ).rows;

    beforeAll(async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sarati-schema-'));
      const schema = join(dir, 'schema.sql');
      writeFileSync(schema, fileIn(BEFORE_077, 'apps/service/db/schema.sql'));
      url = await createE2eDatabase(ADMIN_URL, schema, options);
      rmSync(dir, { recursive: true });
      db = new Client({ connectionString: url });
      await db.connect();
      for (const [i, [what, text]] of TEXTS.entries()) {
        await db.query(
          `INSERT INTO domain_events (id, actor_type, type, payload, created_at) VALUES ($1, 'user', $2, $3::json, now())`,
          [events[i], what, text],
        );
      }
      const [author, source, target] = [randomUUID(), randomUUID(), randomUUID()];
      await db.query(
        `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'cut@e2e.local', 'Cut', now(), now())`,
        [author],
      );
      await db.query(
        `INSERT INTO workflows (id, name, created_at, updated_at) VALUES ($1, 'wf', now(), now())`,
        [workflow],
      );
      await db.query(
        `INSERT INTO workflow_branches (id, workflow_id, name) VALUES ($1, $3, 'lane'), ($2, $3, 'main')`,
        [source, target, workflow],
      );
      await db.query(
        `INSERT INTO workflow_reviews (id, workflow_id, source_branch_id, target_branch_id, title, author_id, last_test)
       VALUES ($1, $2, $3, $4, 'r', $5, $6::json)`,
        [review, workflow, source, target, author, JSON.stringify(tested)],
      );
      await db.query(
        `INSERT INTO review_test_results (id, workflow_id, review_id, source_version_id, target_version_id, verdict, decisive, tested_at, summary)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'red', true, $5, $6::json)`,
        [
          workflow,
          review,
          tested.source_version_id,
          tested.target_version_id,
          tested.tested_at,
          JSON.stringify(tested),
        ],
      );
      const [org, env, hook, poll] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await db.query(
        `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, 'o', false, now(), now())`,
        [org],
      );
      await db.query(`INSERT INTO environments (id, org_id, name) VALUES ($1, $2, 'staging')`, [env, org]);
      await db.query(
        `INSERT INTO runtime_trigger_activations (id, workflow_id, environment_id, trigger_node_id, kind, trigger_type, materialized)
         VALUES ($1, $3, $4, 'hook', 'registered_webhook', 'github.new_push', '{}'), ($2, $3, $4, 'poll', 'polling', 'http.new_item', '{}')`,
        [hook, poll, workflow, env],
      );
      await db.query(
        `INSERT INTO runtime_activation_store (activation_id, key, value) VALUES ($1, 'webhook.registration', $3), ($2, 'poll.seen', $4)`,
        [hook, poll, REGISTERED, SEEN],
      );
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
      const stored = await db.query(
        `SELECT r.last_test::jsonb AS last_test, t.summary::jsonb AS summary, r.last_test -> 'head' ->> 'run_id' AS run_id
         FROM workflow_reviews r JOIN review_test_results t ON t.review_id = r.id`,
      );
      expect(stored.rows).toEqual([{ last_test: whole, summary: whole, run_id: 'after' }]);
      await db.query(`SELECT payload::jsonb FROM domain_events ${readable}`);

      const before = await versionsOfRows();
      await upgrade();
      expect(await versionsOfRows()).toEqual(before);
    }, 60_000);

    it('goes through, leaves the id of an event a poll has seen as its app sent it, and repairs a webhook registration, both times', async () => {
      for (const time of ['first', 'second']) {
        await upgrade();
        const { rows } = await db.query(
          `SELECT s.key, s.value::text AS value, a.webhook_url FROM runtime_activation_store s
             JOIN runtime_trigger_activations a ON a.id = s.activation_id ORDER BY s.key`,
        );
        expect([time, rows]).toEqual([
          time,
          [
            { key: 'poll.seen', value: SEEN, webhook_url: null },
            {
              key: 'webhook.registration',
              value: REGISTERED.replaceAll(String.raw`\ud83d`, '�'),
              webhook_url: 'https://e2e.example/hook',
            },
          ],
        ]);
      }
    }, 60_000);
  },
);

describe('what 077 repairs', () => {
  it('the start-up check looks for just what 077 repairs', () => {
    const migration = readFileSync(
      join(THIS_SERVICE, 'db', 'migrations', '077_event_text_whole.sql'),
      'utf8',
    );
    const [, first, second] = /broken CONSTANT text := '(.+)'\s+\|\| '(.+)';/.exec(migration)!;
    expect(CANARY).toContain(`'${first}${second}'`);
  });

  it('032 looks for the same in a registration', () => {
    const text = (file: string): string => readFileSync(join(THIS_SERVICE, 'db', 'migrations', file), 'utf8');
    const [, first, second] = /broken CONSTANT text := '(.+)'\s+\|\| '(.+)';/.exec(
      text('077_event_text_whole.sql'),
    )!;
    expect(text('032_activation_webhook_url.sql').split(`'${first}${second}'`)).toHaveLength(2);
  });

  it('027 and 077 look for the same', () => {
    const pattern = (file: string): string =>
      /broken CONSTANT text := [^;]+;/.exec(
        readFileSync(join(THIS_SERVICE, 'db', 'migrations', file), 'utf8'),
      )![0];
    expect(pattern('027_review_test_results.sql')).toBe(pattern('077_event_text_whole.sql'));
  });

  it('027, 032 and 077 repair it in the same way', () => {
    const repairs = [
      '027_review_test_results.sql',
      '032_activation_webhook_url.sql',
      '077_event_text_whole.sql',
    ].flatMap((file) =>
      [
        ...readFileSync(join(THIS_SERVICE, 'db', 'migrations', file), 'utf8').matchAll(
          /SET (\w+) = (.+?)::json\n/gs,
        ),
      ].map(([, column, repair]) => repair!.replace(`${column}::text`, 'it').replace(/\n\s+/g, ' ')),
    );
    expect(repairs).toHaveLength(4);
    expect(new Set(repairs).size).toBe(1);
  });
});

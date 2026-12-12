import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M055 = readFileSync(join(__dirname, '..', 'db', 'migrations', '055_email_challenges.sql'), 'utf8');
const M056 = readFileSync(join(__dirname, '..', 'db', 'migrations', '056_password_protection.sql'), 'utf8');

const COLUMNS = `SELECT column_name, data_type, character_maximum_length, is_nullable, column_default, generation_expression
                   FROM information_schema.columns WHERE table_name = 'email_challenges' ORDER BY column_name`;
const CONSTRAINTS = `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
                      WHERE conrelid = 'public.email_challenges'::regclass ORDER BY conname`;
const INDEXES = `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'email_challenges' ORDER BY indexname`;

describe('migration 055: a table of emailed-code challenges (scratch DB)', () => {
  let upgraded: Client;
  let fresh: Client;
  let earlier: Client;
  const ada = randomUUID();

  beforeAll(async () => {
    upgraded = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    earlier = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), fresh.connect(), earlier.connect()]);
    await upgraded.query(`DROP TABLE email_challenges`);
    await upgraded.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'ada@e2e.local', 'Ada', now(), now())`,
      [ada],
    );
  }, 30_000);

  afterAll(async () => {
    await Promise.all([upgraded.end(), fresh.end(), earlier.end()]);
  });

  it('builds what a fresh database has once 056 adds its column, and run again changes nothing', async () => {
    await upgraded.query(M055);
    await upgraded.query(M055);
    expect((await upgraded.query(COLUMNS)).rows).toHaveLength(17);
    await upgraded.query(M056);
    await upgraded.query(M056);

    expect((await upgraded.query(COLUMNS)).rows).toEqual((await fresh.query(COLUMNS)).rows);
    expect((await upgraded.query(COLUMNS)).rows).toHaveLength(18);
    expect((await upgraded.query(CONSTRAINTS)).rows).toEqual((await fresh.query(CONSTRAINTS)).rows);
    expect((await upgraded.query(INDEXES)).rows).toEqual((await fresh.query(INDEXES)).rows);
  });

  it('brings forward the table an earlier build of 055 made, with no mailbox: its pending sign-ups go, and it ends as a fresh database has it', async () => {
    await earlier.query(`ALTER TABLE email_challenges DROP COLUMN mailbox`);
    await earlier.query(
      `CREATE INDEX ix_email_challenges_email_created ON email_challenges USING btree (email, created_at)`,
    );
    await earlier.query(
      `INSERT INTO email_challenges (id, purpose, email, code_hash, expires_at)
       VALUES (gen_random_uuid(), 'sign_up', 'waiting@e2e.local', repeat('0', 64), now() + interval '10 minutes')`,
    );

    await earlier.query(M055);
    await earlier.query(M055);

    expect((await earlier.query(`SELECT 1 FROM email_challenges`)).rows).toEqual([]);
    expect((await earlier.query(COLUMNS)).rows).toEqual((await fresh.query(COLUMNS)).rows);
    expect((await earlier.query(CONSTRAINTS)).rows).toEqual((await fresh.query(CONSTRAINTS)).rows);
    expect((await earlier.query(INDEXES)).rows).toEqual((await fresh.query(INDEXES)).rows);
  });

  it('derives its sends, guesses and last send from the times it holds, and takes no count written by hand', async () => {
    const { rows } = await fresh.query<{ sends: number; attempts: number; last: boolean }>(
      `INSERT INTO email_challenges (id, purpose, email, mailbox, sent_at, guessed_at, expires_at)
       VALUES (gen_random_uuid(), 'sign_up', 'counted@e2e.local', 'counted@e2e.local',
               ARRAY[now() - interval '2 minutes', now() - interval '1 minute'], ARRAY[now(), now()], now())
       RETURNING sends, attempts, last_sent_at = now() - interval '1 minute' AS last`,
    );
    expect(rows).toEqual([{ sends: 2, attempts: 2, last: true }]);
    await expect(fresh.query(`UPDATE email_challenges SET sends = 1`)).rejects.toThrow(
      /can only be updated to DEFAULT/,
    );
  });

  it('refuses a challenge for no known purpose, an address not in lower case, a count below its floor, or a spent one still holding a code or a password, and goes with its account', async () => {
    const row = (fields: {
      purpose?: string;
      email?: string;
      sends?: number;
      spent?: boolean;
      code?: string;
    }) =>
      upgraded.query(
        `INSERT INTO email_challenges (id, purpose, email, mailbox, user_id, sent_at, code_hash, expires_at, consumed_at)
         VALUES (gen_random_uuid(), $1, $2, $7, $3, array_fill(now(), ARRAY[$4::int]), $5, now() + interval '10 minutes',
                 CASE WHEN $6 THEN now() END)`,
        [
          fields.purpose ?? 'password_reset',
          fields.email ?? 'ada@e2e.local',
          ada,
          fields.sends ?? 1,
          fields.code ?? null,
          fields.spent ?? false,
          'ada@e2e.local',
        ],
      );
    await expect(row({ purpose: 'magic_link' })).rejects.toThrow(/email_challenges_purpose_check/);
    await expect(row({ email: 'Ada@e2e.local' })).rejects.toThrow(/email_challenges_email_check/);
    await expect(row({ sends: 0 })).rejects.toThrow(/email_challenges_counts_check/);
    await expect(row({ spent: true, code: '0'.repeat(64) })).rejects.toThrow(
      /email_challenges_consumed_check/,
    );
    await row({ spent: true });
    await row({ code: '0'.repeat(64) });

    await upgraded.query(`DELETE FROM users WHERE id = $1`, [ada]);
    expect((await upgraded.query(`SELECT 1 FROM email_challenges`)).rows).toEqual([]);
  });
});

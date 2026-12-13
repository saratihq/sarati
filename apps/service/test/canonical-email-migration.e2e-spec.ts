import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { heldAddress } from '../src/mail/recipient';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M057_FILE = '057_canonical_email.sql';
const M057 = readFileSync(join(__dirname, '..', 'db', 'migrations', M057_FILE), 'utf8');

const SHAPE = `SELECT
    (SELECT pg_get_functiondef('public.canonical_email(text)'::regprocedure)) AS fn,
    (SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'ix_users_canonical_email') AS ix,
    (SELECT json_agg(row(column_name, data_type, character_maximum_length, is_nullable, column_default)::text
      ORDER BY column_name) FROM information_schema.columns
      WHERE table_name = 'oidc_login_states' AND column_name IN ('bot_token', 'bot_check_key', 'bot_verdict')) AS bot_check,
    (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'oidc_login_states_bot_verdict_check') AS verdicts`;

/** Every spelling of one mailbox a person may type, and the mailbox apart from it that looks most like it. */
const MAILBOXES: { same: string[]; apart: string[] }[] = [
  {
    same: [
      'jsmith@gmail.com',
      'J.Smith@Gmail.com',
      'j.s.m.i.t.h+news@googlemail.com',
      'JSMITH@ＧＭＡＩＬ.com',
    ],
    apart: ['jsmith2@gmail.com', 'jsmith@gmail.co'],
  },
  {
    same: [
      'pat@bücher.example',
      'Pat@BÜCHER.example',
      'pat@xn--bcher-kva.example',
      'pat+tag@xn--BCHER-kva.example',
    ],
    apart: ['pat@bucher.example'],
  },
  {
    same: ['a.b@example.com', 'A.B+x@Example.com'],
    apart: ['ab@example.com', '+a.b@example.com'],
  },
];

/** Migration 057 and its one-account-per-mailbox reading of an address; the clash an instance may already hold survives it (scratch DBs). */
describe('migration 057: an account is found at its mailbox however it is spelled, and an upgrade keeps every account (scratch DB)', () => {
  let upgraded: Client;
  let fresh: Client;

  const probed = async (db: Client): Promise<boolean> =>
    ((await db.query(CANARIES.find((c) => c.migration === M057_FILE)!.probe)).rowCount ?? 0) > 0;

  const seed = (db: Client, email: string): Promise<unknown> =>
    db.query(
      `INSERT INTO users (id, email, name, email_verified, created_at, updated_at) VALUES ($1, $2, 'x', true, now(), now())`,
      [randomUUID(), email],
    );

  // A code an earlier version sent, its mailbox the address as mail is delivered to it.
  const challenge = (db: Client, email: string, mailbox: string): Promise<unknown> =>
    db.query(
      `INSERT INTO email_challenges (id, purpose, email, mailbox, expires_at)
       VALUES ($1, 'sign_up', $2, $3, now() + interval '10 minutes')`,
      [randomUUID(), email, mailbox],
    );

  const mailboxes = async (db: Client): Promise<string[]> =>
    (
      await db.query<{ mailbox: string }>(`SELECT mailbox FROM email_challenges ORDER BY email COLLATE "C"`)
    ).rows.map((row) => row.mailbox);

  beforeAll(async () => {
    upgraded = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    fresh = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await Promise.all([upgraded.connect(), fresh.connect()]);
    await upgraded.query(`DROP INDEX ix_users_canonical_email`);
    await upgraded.query(`DROP FUNCTION canonical_email(text)`);
    await upgraded.query(
      `ALTER TABLE oidc_login_states DROP COLUMN bot_token, DROP COLUMN bot_check_key, DROP COLUMN bot_verdict`,
    );
    for (const email of ['jsmith@gmail.com', 'j.smith@gmail.com', 'jsmith+work@googlemail.com']) {
      await seed(upgraded, email);
    }
    await challenge(upgraded, 'j.smith+promo@googlemail.com', 'j.smith+promo@googlemail.com');
    await challenge(upgraded, 'pat+x@bücher.example', 'pat+x@xn--bcher-kva.example');
    await challenge(upgraded, 'plain@example.com', 'plain@example.com');
    await upgraded.query(
      `INSERT INTO oidc_login_states (state_hash, nonce, code_verifier, binding_hash, purpose, expires_at)
       VALUES ('under-way', 'n', 'v', 'b', 'sign_in', now() + interval '10 minutes')`,
    );
  }, 30_000);

  afterAll(async () => {
    await Promise.all([upgraded.end(), fresh.end()]);
  });

  it('builds what a fresh database has over three accounts already sharing one mailbox, keeping all three, and run again changes nothing', async () => {
    expect(await probed(upgraded)).toBe(false);
    await upgraded.query(M057);
    const keyed = await mailboxes(upgraded);
    await upgraded.query(M057);
    expect(await mailboxes(upgraded)).toEqual(keyed);
    expect((await upgraded.query(SHAPE)).rows).toEqual((await fresh.query(SHAPE)).rows);
    expect(await probed(upgraded)).toBe(true);
    const sharing = await upgraded.query<{ email: string }>(
      `SELECT email FROM users WHERE canonical_email(email) = canonical_email('jsmith@gmail.com')
          AND deleted_at IS NULL AND email_verified ORDER BY email COLLATE "C"`,
    );
    expect(sharing.rows.map((row) => row.email)).toEqual([
      'j.smith@gmail.com',
      'jsmith+work@googlemail.com',
      'jsmith@gmail.com',
    ]);
    expect(
      (await upgraded.query(`SELECT bot_token, bot_check_key, bot_verdict FROM oidc_login_states`)).rows,
    ).toEqual([{ bot_token: null, bot_check_key: null, bot_verdict: null }]);
  });

  it('keys every code an earlier version sent by the mailbox canonical_email reads, and one written after it on a re-run', async () => {
    expect(await mailboxes(upgraded)).toEqual([
      'jsmith@gmail.com',
      'pat@xn--bcher-kva.example',
      'plain@example.com',
    ]);
    await challenge(upgraded, 'late+x@example.com', 'late+x@example.com');
    await upgraded.query(M057);
    expect(await mailboxes(upgraded)).toEqual([
      'jsmith@gmail.com',
      'late@example.com',
      'pat@xn--bcher-kva.example',
      'plain@example.com',
    ]);
  });

  it('reads every spelling of one mailbox, as an account holds it, as that mailbox, and no other mailbox as it', async () => {
    const read = async (address: string): Promise<string> =>
      (await fresh.query<{ c: string }>(`SELECT canonical_email($1) AS c`, [heldAddress(address)])).rows[0]!
        .c;
    const seen = new Map<string, string>();
    for (const { same, apart } of MAILBOXES) {
      const readings = await Promise.all(same.map(read));
      expect(new Set(readings).size).toBe(1);
      for (const other of apart) expect(await read(other)).not.toBe(readings[0]);
      expect(seen.has(readings[0]!)).toBe(false);
      seen.set(readings[0]!, same[0]!);
    }
  });

  it('reads an address in any letter case as its mailbox, whether or not it is spelled as an account holds it', async () => {
    const read = async (address: string): Promise<string> =>
      (await fresh.query<{ c: string }>(`SELECT canonical_email($1) AS c`, [address])).rows[0]!.c;
    expect(await read('J.Smith+News@GoogleMail.COM')).toBe('jsmith@gmail.com');
    expect(await read('Pat+Work@Example.ORG')).toBe('pat@example.org');
  });

  it('finds the live, confirmed accounts at a mailbox through the index', async () => {
    await seed(fresh, 'indexed@example.com');
    await fresh.query('SET enable_seqscan = off');
    const plan = await fresh.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT 1 FROM users WHERE canonical_email(email) = canonical_email('indexed+x@example.com')
          AND deleted_at IS NULL AND email_verified`,
    );
    await fresh.query('RESET enable_seqscan');
    expect(plan.rows.map((row) => row['QUERY PLAN']).join('\n')).toContain('ix_users_canonical_email');
  });
});

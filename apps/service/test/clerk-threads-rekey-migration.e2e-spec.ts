import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M059 = readFileSync(join(__dirname, '..', 'db', 'migrations', '059_clerk_threads_rekey.sql'), 'utf8');

interface Thread {
  id: string;
  user_key: string;
  workflow_id: string | null;
}

describe("migration 059: composer threads move to the account's own id (a scratch DB per case)", () => {
  let db: Client;

  beforeEach(async () => {
    db = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await db.connect();
  }, 30_000);

  afterEach(() => db.end());

  const account = async (stored: string | null): Promise<string> => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, clerk_user_id, created_at, updated_at) VALUES ($1, $2, 'Before', $3, now(), now())`,
      [id, `${id}@e2e.local`, stored],
    );
    return id;
  };

  const workflow = async (): Promise<string> => {
    const id = randomUUID();
    await db.query(`INSERT INTO workflows (id, name) VALUES ($1, 'canvas')`, [id]);
    return id;
  };

  const thread = async (
    userKey: string,
    workflowId: string | null,
    updatedAt: string,
    messages = 1,
  ): Promise<string> => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO composer_threads (user_key, workflow_id, updated_at, last_seq) VALUES ($1, $2, $3, $4) RETURNING id`,
      [userKey, workflowId, updatedAt, messages],
    );
    await db.query(
      `INSERT INTO composer_thread_events (thread_id, seq, event) SELECT $1, seq, '{}' FROM generate_series(1, $2::int) AS seq`,
      [rows[0]!.id, messages],
    );
    return rows[0]!.id;
  };

  const threads = async (): Promise<Thread[]> =>
    (await db.query<Thread>(`SELECT id, user_key, workflow_id FROM composer_threads ORDER BY id`)).rows;

  const conversationsOf = async (userKey: string): Promise<Array<Thread & { messages: number }>> =>
    (
      await db.query<Thread & { messages: number }>(
        `SELECT t.id, t.user_key, t.workflow_id,
                (SELECT count(*)::int FROM composer_thread_events e WHERE e.thread_id = t.id) AS messages
           FROM composer_threads t WHERE t.user_key = $1 ORDER BY t.id`,
        [userKey],
      )
    ).rows;

  const eventsOf = async (): Promise<string[]> =>
    (
      await db.query<{ thread_id: string }>(`SELECT thread_id FROM composer_thread_events ORDER BY thread_id`)
    ).rows.map((row) => row.thread_id);

  const canaryPasses = async (): Promise<boolean> => {
    const probe = CANARIES.find((c) => c.migration === '059_clerk_threads_rekey.sql')?.probe;
    if (!probe) throw new Error('no canary for 059');
    return ((await db.query(probe)).rowCount ?? 0) > 0;
  };

  it('re-keys every stored subject, settles each clash to the thread updated last, leaves an orphan, and run again changes nothing', async () => {
    const orphanKey = 'user_2OrphanNoAccountStoresThis0';
    const orphan = await thread(orphanKey, null, '2026-01-01T00:00:00Z');
    expect(await canaryPasses()).toBe(true);

    const clerkId = 'user_2NNEqL2nrIRdJ194ndJqAHwEfxC';
    const madeByClerk = await account(clerkId);
    const canvas = await workflow();
    const quiet = await workflow();
    const lostScratch = await thread(madeByClerk, null, '2026-02-01T00:00:00Z');
    const keptScratch = await thread(clerkId, null, '2026-03-01T00:00:00Z');
    const keptCanvas = await thread(madeByClerk, canvas, '2026-03-01T00:00:00Z');
    const lostCanvas = await thread(clerkId, canvas, '2026-02-01T00:00:00Z');
    const moved = await thread(clerkId, quiet, '2026-02-01T00:00:00Z');

    const tokenSubject = 'sub-from-the-retired-token-sign-in';
    const signedInByToken = await account(tokenSubject);
    const tied = await workflow();
    const tieKept = await thread(signedInByToken, tied, '2026-04-01T00:00:00Z');
    const tieLost = await thread(tokenSubject, tied, '2026-04-01T00:00:00Z');
    const tokenScratch = await thread(tokenSubject, null, '2026-04-01T00:00:00Z');

    const untouched = await account(null);
    const ownScratch = await thread(untouched, null, '2026-04-01T00:00:00Z');
    expect(await canaryPasses()).toBe(false);

    const expected: Thread[] = [
      { id: keptScratch, user_key: madeByClerk, workflow_id: null },
      { id: keptCanvas, user_key: madeByClerk, workflow_id: canvas },
      { id: moved, user_key: madeByClerk, workflow_id: quiet },
      { id: tokenScratch, user_key: signedInByToken, workflow_id: null },
      { id: tieKept, user_key: signedInByToken, workflow_id: tied },
      { id: ownScratch, user_key: untouched, workflow_id: null },
      { id: orphan, user_key: orphanKey, workflow_id: null },
    ].sort((a, b) => (a.id < b.id ? -1 : 1));

    await db.query(M059);
    expect(await canaryPasses()).toBe(true);
    expect(await threads()).toEqual(expected);
    const events = await eventsOf();
    expect(events).toEqual(expected.map((t) => t.id));
    expect([lostScratch, lostCanvas, tieLost].filter((id) => events.includes(id))).toEqual([]);

    await db.query(M059);
    expect(await threads()).toEqual(expected);
    expect(await eventsOf()).toEqual(events);
    expect(await canaryPasses()).toBe(true);
  });

  it('never lets a thread with no messages replace one with messages, whichever key holds it and however much later it changed', async () => {
    const clerkId = 'user_2GraceHopperMadeByClerkTwo0';
    const grace = await account(clerkId);
    const [reopened, firstUpgrade, bothEmpty] = [await workflow(), await workflow(), await workflow()];
    const moved = await thread(grace, reopened, '2026-02-01T00:00:00Z', 3);
    await thread(clerkId, reopened, '2026-03-01T00:00:00Z', 0);
    const underClerk = await thread(clerkId, firstUpgrade, '2026-02-01T00:00:00Z', 2);
    await thread(grace, firstUpgrade, '2026-03-01T00:00:00Z', 0);
    await thread(grace, bothEmpty, '2026-02-01T00:00:00Z', 0);
    const newerEmpty = await thread(clerkId, bothEmpty, '2026-03-01T00:00:00Z', 0);

    const expected = [
      { id: moved, user_key: grace, workflow_id: reopened, messages: 3 },
      { id: underClerk, user_key: grace, workflow_id: firstUpgrade, messages: 2 },
      { id: newerEmpty, user_key: grace, workflow_id: bothEmpty, messages: 0 },
    ].sort((a, b) => (a.id < b.id ? -1 : 1));

    await db.query(M059);
    expect(await conversationsOf(grace)).toEqual(expected);
    expect(await conversationsOf(clerkId)).toEqual([]);

    await db.query(M059);
    expect(await conversationsOf(grace)).toEqual(expected);
    expect(await canaryPasses()).toBe(true);
  });

  it('keeps the thread changed last when both have messages, however many more the older one holds, whichever key holds it', async () => {
    const clerkId = 'user_2KatherineJohnsonByClerk000';
    const katherine = await account(clerkId);
    const canvas = await workflow();
    await thread(katherine, null, '2026-02-01T00:00:00Z', 3);
    const newerUnderClerk = await thread(clerkId, null, '2026-03-01T00:00:00Z', 1);
    await thread(clerkId, canvas, '2026-02-01T00:00:00Z', 3);
    const newerUnderAccount = await thread(katherine, canvas, '2026-03-01T00:00:00Z', 1);

    const expected = [
      { id: newerUnderClerk, user_key: katherine, workflow_id: null, messages: 1 },
      { id: newerUnderAccount, user_key: katherine, workflow_id: canvas, messages: 1 },
    ].sort((a, b) => (a.id < b.id ? -1 : 1));

    await db.query(M059);
    expect(await conversationsOf(katherine)).toEqual(expected);
    expect(await conversationsOf(clerkId)).toEqual([]);

    await db.query(M059);
    expect(await conversationsOf(katherine)).toEqual(expected);
    expect(await canaryPasses()).toBe(true);
  });
});

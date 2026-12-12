import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CANARIES } from '../src/database/schema-guard';
import { STRANDED_DECISION_ERROR } from '../src/runs/run-reaper.service';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const M053 = readFileSync(
  join(__dirname, '..', 'db', 'migrations', '053_stranded_decision_error.sql'),
  'utf8',
);

const named = (who: string): string =>
  `Decided by ${who}, but the run could not resume to take the decision — run it again`;

describe('migration 053: a reaped run names no one who decided (scratch DB)', () => {
  let db: Client;
  const user = randomUUID();

  const rows: Array<{ id: string; status: string; error: string | null; after: string | null }> = [
    { id: 'named', status: 'error', error: named('Ada Lovelace'), after: STRANDED_DECISION_ERROR },
    { id: 'someone', status: 'error', error: named('someone'), after: STRANDED_DECISION_ERROR },
    { id: 'wildcards', status: 'error', error: named('100%_odd, but'), after: STRANDED_DECISION_ERROR },
    { id: 'already', status: 'error', error: STRANDED_DECISION_ERROR, after: STRANDED_DECISION_ERROR },
    {
      id: 'waiting-note',
      status: 'error',
      error: 'Decided by Ada — the run has yet to take it',
      after: 'Decided by Ada — the run has yet to take it',
    },
    {
      id: 'other-tail',
      status: 'error',
      error: `${named('Ada')} later`,
      after: `${named('Ada')} later`,
    },
    {
      id: 'expired',
      status: 'error',
      error: 'Approval window expired before a decision was recorded.',
      after: 'Approval window expired before a decision was recorded.',
    },
    { id: 'not-ended', status: 'waiting', error: named('Bob'), after: named('Bob') },
    { id: 'completed', status: 'completed', error: null, after: null },
  ];

  beforeAll(async () => {
    db = new Client({ connectionString: await createE2eDatabase(ADMIN_URL) });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'ada@e2e.local', 'Ada', now(), now())`,
      [user],
    );
    for (const r of rows) {
      await db.query(
        `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, error, started_at) VALUES ($1, $1, $2, 'plan', $3, $4, now())`,
        [r.id, user, r.status, r.error],
      );
    }
  }, 30_000);

  afterAll(() => db.end());

  const errors = async (): Promise<Record<string, string | null>> =>
    Object.fromEntries(
      (await db.query<{ id: string; error: string | null }>(`SELECT id, error FROM runtime_runs`)).rows.map(
        (r) => [r.id, r.error],
      ),
    );

  const canaryPasses = async (): Promise<boolean> => {
    const probe = CANARIES.find((c) => c.migration === '053_stranded_decision_error.sql')?.probe;
    if (!probe) throw new Error('no canary for 053');
    return ((await db.query(probe)).rowCount ?? 0) > 0;
  };

  it('rewrites each ended run whose error named who decided to the nameless error, touches no other, and run again changes nothing', async () => {
    expect(await canaryPasses()).toBe(false);
    const first = await db.query(M053);
    expect(await canaryPasses()).toBe(true);
    expect(first.rowCount).toBe(3);
    expect(await errors()).toEqual(Object.fromEntries(rows.map((r) => [r.id, r.after])));

    const again = await db.query(M053);
    expect(again.rowCount).toBe(0);
    expect(await errors()).toEqual(Object.fromEntries(rows.map((r) => [r.id, r.after])));
  });
});

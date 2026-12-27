import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { type HandedOn, RunRecorderService } from '../src/runtime/run-recorder.service';
import { UncleanEnds } from '../src/runtime/unclean-ends';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const USER = '00000000-0000-0000-0000-000000000001';
const HOUR_MS = 60 * 60_000;

interface StepRow {
  status: string;
  started_at: Date;
  waiting_topic: string | null;
  waiting_since: Date | null;
  waiting_timeout_at: Date | null;
}

/** The recorder's wait writes against real Postgres: deadlines kept on replay and upgrade, and a lost unpark repaired. */
describe('run recorder waits (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let recorder: RunRecorderService;

  const step = async (runId: string, stepKey: string): Promise<StepRow> =>
    (
      await db.query<StepRow>(
        `SELECT status, started_at, waiting_topic, waiting_since, waiting_timeout_at
           FROM runtime_run_steps WHERE run_id = $1 AND step_key = $2`,
        [runId, stepKey],
      )
    ).rows[0]!;
  const run = async (runId: string): Promise<{ status: string; decided_by: string | null }> =>
    (
      await db.query<{ status: string; decided_by: string | null }>(
        `SELECT r.status, (SELECT string_agg(s.decided_by::text, ',') FROM runtime_run_steps s WHERE s.run_id = r.id) AS decided_by FROM runtime_runs r WHERE r.id = $1`,
        [runId],
      )
    ).rows[0]!;
  const start = async (runId: string, stepKey: string, startedAgoMs = 0): Promise<void> => {
    await recorder.runStarted(runId, runId, USER, { id: 'p' });
    await recorder.stepStarted(runId, stepKey, stepKey, 'waitForEvent');
    await db.query(
      `UPDATE runtime_run_steps SET started_at = started_at - make_interval(secs => $3::double precision / 1000)
        WHERE run_id = $1 AND step_key = $2`,
      [runId, stepKey, startedAgoMs],
    );
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'rec@e2e.local', 'Rec', now(), now())`,
      [USER],
    );
    process.env.PGBOSS_ENABLED = 'false';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    recorder = app.get(RunRecorderService);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('keeps text Postgres refuses or cannot read back whole wherever it writes it', async () => {
    const [sent, kept] = ['a\0b \ud83d', 'a�b �'];
    const plan = {
      id: 'p',
      nodes: [{ id: 'one', kind: 'action', name: sent }],
    };
    await recorder.runStarted('r-text', 'r-text', USER, plan);
    for (const key of ['one', 'two', 'three']) await recorder.stepStarted('r-text', key, key, 'action');
    await recorder.stepWarnings('r-text', 'one', [sent]);
    await recorder.stepFinished('r-text', 'one', { [sent]: sent }, null);
    await recorder.stepFinished('r-text', 'two', null, sent);
    await recorder.stepContinued('r-text', 'two', { text: sent, error: { message: sent }, __errored: true });
    await recorder.stepTryFailed('r-text', 'three', 1, { error: sent });
    await recorder.runFinished('r-text', { one: sent }, sent);

    const { rows: steps } = await db.query(
      `SELECT step_key, output, warnings, error, handed_on, output -> 'none' AS o, warnings -> 'none' AS w, handed_on -> 'none' AS h
         FROM runtime_run_steps WHERE run_id = 'r-text' ORDER BY started_at`,
    );
    expect(steps).toMatchObject([
      { step_key: 'one', output: { [kept]: kept }, warnings: [kept], error: null },
      { step_key: 'two', error: kept, handed_on: { text: kept, error: { message: kept } } },
      { step_key: 'three', error: kept },
    ]);
    const { rows: runs } = await db.query(
      `SELECT status, outputs, error, plan, plan -> 'step_names' AS names, outputs -> 'none' AS o FROM runtime_runs WHERE id = 'r-text'`,
    );
    expect(runs).toMatchObject([{ status: 'error', outputs: { one: kept }, error: kept }]);
    expect(JSON.stringify(runs[0])).toContain(kept);

    const handOn = async (handedOn: HandedOn): Promise<unknown> => {
      await recorder.stepContinued('r-text', 'three', handedOn);
      const { rows } = await db.query<{ handed_on: unknown }>(
        `SELECT handed_on FROM runtime_run_steps WHERE run_id = 'r-text' AND step_key = 'three'`,
      );
      return rows[0]!.handed_on;
    };
    const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
    const had = {
      usage,
      truncated: true,
      error: { message: 'no answer in 9 turns' },
      __errored: true,
    } as const;
    const took = [{ kind: 'text', text: 'x'.repeat(30_000) }] as unknown as HandedOn['steps'];
    const cutSteps = expect.objectContaining({ truncated: true, size_chars: JSON.stringify(took).length });
    const half = 'half an answer '.repeat(500);
    expect(await handOn({ ...had, text: half, steps: took })).toEqual({
      ...had,
      text: half,
      steps: cutSteps,
    });
    expect(await handOn({ ...had, text: 'y'.repeat(50_000), steps: took })).toEqual({
      ...had,
      text: expect.stringMatching(/^y{8000}$/),
      steps: cutSteps,
    });

    await recorder.stepStarted('r-text', 'two', 'two', 'action');
    const again = await db.query(
      `SELECT continued, handed_on FROM runtime_run_steps WHERE run_id = 'r-text' AND step_key = 'two'`,
    );
    expect(again.rows).toEqual([{ continued: false, handed_on: null }]);
    await recorder.stepFinished('r-text', 'two', null, sent);

    await recorder.stepStarted('r-text', 'four', 'four', 'action');
    await recorder.stepInterrupted('r-text', 'four');
    await recorder.runUnwoundByCancel('r-text');
    const { rows: ended } = await db.query(
      `SELECT step_key, error FROM runtime_run_steps WHERE run_id = 'r-text' AND step_key IN ('two', 'three', 'four') ORDER BY step_key`,
    );
    expect(ended).toEqual([
      { step_key: 'four', error: 'Cancelled before it finished' },
      { step_key: 'three', error: kept },
      { step_key: 'two', error: kept },
    ]);
  });

  it('parks a wait due one window after its step started, and a replay keeps that deadline', async () => {
    await start('r-fresh', 'approve');
    const { started_at } = await step('r-fresh', 'approve');
    const due = await recorder.stepWaiting('r-fresh', 'approve', 'approval', HOUR_MS);
    expect(due).toEqual(new Date(started_at.getTime() + HOUR_MS));
    expect(await step('r-fresh', 'approve')).toMatchObject({
      waiting_topic: 'approval',
      waiting_since: started_at,
      waiting_timeout_at: due,
    });
    expect((await run('r-fresh')).status).toBe('waiting');

    await new Promise((r) => setTimeout(r, 20));
    expect(await recorder.stepWaiting('r-fresh', 'approve', 'approval', HOUR_MS)).toEqual(due);
    expect((await step('r-fresh', 'approve')).waiting_timeout_at).toEqual(due);
  });

  it('parks a timer until the deadline its substrate armed, moves it to the one a re-run arms, and a replay that arms none keeps it', async () => {
    const timer = 'orchestr:timer:pause';
    await start('r-armed', 'pause', 5_000);
    const { started_at } = await step('r-armed', 'pause');
    const armed = new Date(Date.now() + 61_000);
    expect(await recorder.stepWaiting('r-armed', 'pause', timer, 61_000, null, armed)).toEqual(armed);
    expect(await step('r-armed', 'pause')).toMatchObject({
      waiting_topic: timer,
      waiting_since: started_at,
      waiting_timeout_at: armed,
    });

    const rearmed = new Date(armed.getTime() + 5_000);
    expect(await recorder.stepWaiting('r-armed', 'pause', timer, 61_000, null, rearmed)).toEqual(rearmed);
    expect(await step('r-armed', 'pause')).toMatchObject({
      waiting_since: started_at,
      waiting_timeout_at: rearmed,
    });
    expect((await run('r-armed')).status).toBe('waiting');

    expect(await recorder.stepWaiting('r-armed', 'pause', timer, 61_000)).toEqual(rearmed);
    expect((await step('r-armed', 'pause')).waiting_timeout_at).toEqual(rearmed);
  });

  it('gives a wait no earlier version recorded the deadline its step started with, not a fresh window', async () => {
    await start('r-upgraded', 'second', 20 * 60_000);
    const { started_at } = await step('r-upgraded', 'second');
    const due = await recorder.stepWaiting('r-upgraded', 'second', 'approval', HOUR_MS);
    expect(due).toEqual(new Date(started_at.getTime() + HOUR_MS));
    expect(due!.getTime() - Date.now()).toBeLessThan(41 * 60_000);
  });

  it('never parks a finished step again, and still reports the deadline it had', async () => {
    await start('r-finished', 'pause');
    await recorder.stepWaiting('r-finished', 'pause', 'orchestr:timer:pause', 61_000);
    await recorder.stepResumed('r-finished', 'pause');
    await recorder.stepFinished('r-finished', 'pause', { slept_until: 'x' }, null);
    const { started_at } = await step('r-finished', 'pause');

    const due = await recorder.stepWaiting('r-finished', 'pause', 'orchestr:timer:pause', 61_000);
    expect(due).toEqual(new Date(started_at.getTime() + 61_000));
    expect(await step('r-finished', 'pause')).toMatchObject({ status: 'completed', waiting_topic: null });
    expect((await run('r-finished')).status).toBe('running');
  });

  it('never parks a wait again once it resumed, though its step has not finished, and keeps its deadline', async () => {
    await start('r-resumed', 'approve');
    const due = await recorder.stepWaiting('r-resumed', 'approve', 'approval', HOUR_MS);
    await recorder.stepResumed('r-resumed', 'approve', true);

    expect(await recorder.stepWaiting('r-resumed', 'approve', 'approval', HOUR_MS)).toEqual(due);
    expect(await step('r-resumed', 'approve')).toMatchObject({ status: 'running', waiting_topic: null });
    expect((await run('r-resumed')).status).toBe('running');
  });

  it('ends the steps an earlier start left at work once the run does, and none of this start or a newer one', async () => {
    const ends = app.get(UncleanEnds);
    await ends.begin(1_000);
    const now = Number(ends.thisStart);
    const begunIn = { earlier: now - 1, unnoted: null, now, newer: now + 1 };
    await recorder.runStarted('r-cut', 'r-cut', USER, { id: 'p' });
    for (const [key, start] of Object.entries(begunIn)) {
      await recorder.stepStarted('r-cut', key, key, 'action');
      await db.query(`UPDATE runtime_run_steps SET begun_in = $1 WHERE run_id = 'r-cut' AND step_key = $2`, [
        start,
        key,
      ]);
    }
    await recorder.runFinished('r-cut', {}, null);

    const { rows } = await db.query<{ step_key: string; status: string; continued: boolean }>(
      `SELECT step_key, status, continued FROM runtime_run_steps WHERE run_id = 'r-cut'`,
    );
    expect(Object.fromEntries(rows.map((row) => [row.step_key, [row.status, row.continued]]))).toEqual({
      earlier: ['error', true],
      unnoted: ['error', true],
      now: ['running', false],
      newer: ['running', false],
    });
  });

  it('repairs a wait whose unpark was lost once its step finishes, so the run stops reading waiting', async () => {
    await start('r-lost', 'approve');
    await recorder.stepWaiting('r-lost', 'approve', 'approval', HOUR_MS);
    expect((await run('r-lost')).status).toBe('waiting');
    await recorder.stepFinished('r-lost', 'approve', { decision: 'approved' }, null);
    expect(await step('r-lost', 'approve')).toMatchObject({ status: 'completed', waiting_topic: null });
    expect((await run('r-lost')).status).toBe('running');
  });

  it('credits the claimed decider only when the run takes the event', async () => {
    for (const [runId, answered] of [
      ['r-taken', true],
      ['r-timed-out', false],
    ] as const) {
      await start(runId, 'approve');
      await recorder.stepWaiting(runId, 'approve', 'approval', HOUR_MS);
      await db.query(
        `UPDATE runtime_run_steps SET claimed_at = now(), claimed_by = $2, claimed_payload = '{"d":1}'
          WHERE run_id = $1`,
        [runId, USER],
      );
      await recorder.stepResumed(runId, 'approve', answered);
    }
    expect(await run('r-taken')).toEqual({ status: 'running', decided_by: USER });
    expect(await run('r-timed-out')).toEqual({ status: 'running', decided_by: null });
    const slot = async (runId: string): Promise<unknown> =>
      (await db.query(`SELECT decided_by FROM runtime_runs WHERE id = $1`, [runId])).rows[0];
    expect(await slot('r-taken')).toEqual({ decided_by: USER });
    expect(await slot('r-timed-out')).toEqual({ decided_by: null });

    const resumedAt = async (runId: string): Promise<unknown> =>
      (await db.query(`SELECT resumed_at FROM runtime_run_steps WHERE run_id = $1`, [runId])).rows[0];
    const resumed = await resumedAt('r-taken');
    expect(resumed).toEqual({ resumed_at: expect.any(Date) });

    await recorder.stepResumed('r-taken', 'approve', true);
    expect(await run('r-taken')).toEqual({ status: 'running', decided_by: USER });
    expect(await slot('r-taken')).toEqual({ decided_by: USER });
    expect(await resumedAt('r-taken')).toEqual(resumed);
  });
});

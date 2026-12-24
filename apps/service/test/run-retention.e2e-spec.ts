import { Client } from 'pg';
import request from 'supertest';
import { EntityManager } from 'typeorm';

import { DbosRuntime } from '../src/dbos/dbos-runtime';
import { RunRecorderService } from '../src/runtime/run-recorder.service';
import { RunRetentionService, type RetentionResult } from '../src/runs/run-retention.service';
import { ECHO_CHILD, ir, irNode } from './support/golden-docs';
import {
  bootLimitsApp,
  callStep,
  chain,
  edgeOn,
  HitFixture,
  type LimitsApp,
  MOCK_USER_ID,
  until,
} from './support/limits-fixture';
import { lockProbes, waitingIn } from './support/lock-probes';

const scoped = (runId: string): string => `${MOCK_USER_ID}:${runId}`;
const say = (id: string) => irNode(id, 'text.concat', { texts: [id], separator: '' });
const doc = (marker: string, step = say(marker)) => ({
  ...ir([irNode('trigger', 'orchestr:trigger', {}), step], [edgeOn('trigger', step.id)]),
  name: `retention ${marker}`,
});
const failing = () =>
  doc(
    'failing',
    irNode('fails', 'orchestr:code', { language: 'js', code: "throw new Error('head fails');" }),
  );
const parked = (topic: string) =>
  ir(
    [say('first'), irNode('approval', 'orchestr:wait_for_event', { topic, timeout_ms: 600_000 })],
    [edgeOn('first', 'approval')],
  );

/** Run retention against real Postgres and real DBOS, in process with mock auth, RUN_HISTORY_MAX_AGE_HOURS=1 (constitution row 27). */
describe('run retention (e2e, DBOS on)', () => {
  const fixture = new HitFixture();
  let limits: LimitsApp;
  let dbos: Client;
  const http = () => request(limits.app.getHttpServer());
  const db = () => limits.db;
  const { queuedBehind } = lockProbes(
    () => limits.app,
    () => limits.db,
  );
  const pidOf = async (client: Client): Promise<number> =>
    (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  const retention = () => limits.app.get(RunRetentionService);
  const prune = (signal = new AbortController().signal): Promise<RetentionResult> =>
    retention().prune(signal);

  const deploy = async (workflow: Record<string, unknown>): Promise<string> =>
    (await http().post('/api/deploy').send({ workflow_json: workflow }).expect(201)).body
      .workflow_id as string;

  const run = (runId: string, workflow: unknown, extra: Record<string, unknown> = {}) =>
    http()
      .post('/api/runs/from-ir')
      .send({ run_id: runId, workflow_ir: workflow, ...extra });

  const start = (runId: string, workflow: unknown) =>
    http().post('/api/runs/async').send({ run_id: runId, workflow_ir: workflow }).expect(201);

  const statusOf = async (runId: string): Promise<string | undefined> =>
    (await db().query<{ status: string }>(`SELECT status FROM runtime_runs WHERE id = $1`, [scoped(runId)]))
      .rows[0]?.status;

  const untilStatus = (runId: string, status: string) =>
    until(async () => (await statusOf(runId)) === status, `${runId} ${status}`);

  // Ages each run's whole tree by `hours`, keeping the order they finished in.
  const age = (runIds: string[], hours = 2) =>
    db().query(
      `WITH RECURSIVE tree AS (
         SELECT id FROM runtime_runs WHERE id = ANY($1)
         UNION ALL
         SELECT c.id FROM runtime_runs c JOIN tree t ON c.parent_run_id = t.id
       )
       UPDATE runtime_runs SET finished_at = finished_at - make_interval(hours => $2)
        WHERE id IN (SELECT id FROM tree) AND finished_at IS NOT NULL`,
      [runIds.map(scoped), hours],
    );

  const count = async (sql: string, ids: string[], on = db()): Promise<number> =>
    Number((await on.query<{ n: string }>(sql, [ids])).rows[0]!.n);

  const history = async (ids: string[]) => ({
    runs: await count(`SELECT count(*) AS n FROM runtime_runs WHERE id = ANY($1)`, ids),
    steps: await count(`SELECT count(*) AS n FROM runtime_run_steps WHERE run_id = ANY($1)`, ids),
    charges: await count(
      `SELECT count(*) AS n FROM runtime_sub_workflow_charges WHERE root_run_id = ANY($1)`,
      ids,
    ),
    blobs: await count(`SELECT count(*) AS n FROM runtime_blobs WHERE run_id = ANY($1)`, ids),
  });

  const durable = async (ids: string[]) => ({
    workflows: await count(
      `SELECT count(*) AS n FROM dbos.workflow_status WHERE workflow_uuid = ANY($1)`,
      ids,
      dbos,
    ),
    ops: await count(
      `SELECT count(*) AS n FROM dbos.operation_outputs WHERE workflow_uuid = ANY($1)`,
      ids,
      dbos,
    ),
    notifications: await count(
      `SELECT count(*) AS n FROM dbos.notifications WHERE destination_uuid = ANY($1)`,
      ids,
      dbos,
    ),
  });

  const workflowStatus = async (runId: string): Promise<string | null> =>
    (
      await dbos.query<{ status: string }>(
        `SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`,
        [scoped(runId)],
      )
    ).rows[0]?.status ?? null;

  const insertRun = (id: string, status: string, parent: string | null = null) =>
    db().query(
      `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, started_at, finished_at, parent_run_id)
       VALUES ($1, $2, $3, 'seeded', $4, now() - interval '3 hours', now() - interval '2 hours', $5)`,
      [id, id.slice(MOCK_USER_ID.length + 1), MOCK_USER_ID, status, parent],
    );

  beforeAll(async () => {
    await fixture.listen();
    limits = await bootLimitsApp({ RUN_HISTORY_MAX_AGE_HOURS: '1' });
    const system = new URL(limits.url);
    system.pathname = `${system.pathname}_dbos`;
    dbos = new Client({ connectionString: system.toString() });
    await dbos.connect();
    await retention().booted();
  }, 60_000);

  afterEach(async () => {
    jest.restoreAllMocks();
    // A test leaves nothing past the age for the next one's pass to find.
    await db().query(
      `UPDATE runtime_runs SET finished_at = now() WHERE finished_at < now() - interval '1 hour'`,
    );
  });

  afterAll(async () => {
    await dbos.end();
    await limits.close();
    await fixture.close();
  }, 60_000);

  it('a finished run past the age is deleted with its steps, its sub-workflow runs and charges, its blobs and its DBOS workflow, and one inside the age is kept', async () => {
    const child = await deploy({ ...ECHO_CHILD, name: 'retention child' });
    await run(
      't1-old',
      ir(
        [say('a'), irNode('call', 'orchestr:call_workflow', { workflow_id: child }), say('b')],
        chain(['a', 'call', 'b']),
      ),
    ).expect(201);
    // The young run calls the same workflow later, so its called run is that workflow's sample and the old tree's is not.
    await run('t1-young', ir([irNode('call', 'orchestr:call_workflow', { workflow_id: child })], [])).expect(
      201,
    );
    const [old, young] = [scoped('t1-old'), scoped('t1-young')];
    const called = (
      await db().query<{ id: string }>(`SELECT id FROM runtime_runs WHERE parent_run_id = $1`, [old])
    ).rows.map((r) => r.id);
    expect(called).toHaveLength(1);
    const tree = [old, ...called];
    await db().query(
      `INSERT INTO runtime_sub_workflow_charges (root_run_id, call_key, allowed) VALUES ($1, 'k', true)`,
      [old],
    );
    for (const id of [old, young]) {
      await db().query(
        `INSERT INTO runtime_blobs (id, run_id, filename, mime_type, size_bytes, data)
         VALUES (gen_random_uuid(), $1, 'f.txt', 'text/plain', 1, 'x')`,
        [id],
      );
    }
    await limits.app.get(DbosRuntime).sendEvent(old, 'late', { n: 1 });
    expect(await history(tree)).toEqual({ runs: 2, steps: expect.any(Number), charges: 1, blobs: 1 });
    expect((await history(tree)).steps).toBeGreaterThanOrEqual(4);
    expect(await durable([old])).toEqual({ workflows: 1, ops: expect.any(Number), notifications: 1 });
    const youngBefore = { history: await history([young]), durable: await durable([young]) };
    await age(['t1-old']);

    const pass = await prune();

    expect(pass.deleted).toBe(1);
    expect(await history(tree)).toEqual({ runs: 0, steps: 0, charges: 0, blobs: 0 });
    expect(await durable([old])).toEqual({ workflows: 0, ops: 0, notifications: 0 });
    expect({ history: await history([young]), durable: await durable([young]) }).toEqual(youngBefore);
    expect(youngBefore.durable.workflows).toBe(1);
  }, 60_000);

  it('a run running, one waiting on an approval, and a finished run whose sub-workflow run is still going are never deleted, however old', async () => {
    await insertRun(scoped('t2-running'), 'running');
    await insertRun(scoped('t2-root'), 'completed');
    await insertRun(scoped('t2-child'), 'running', scoped('t2-root'));
    await start('t2-waiting', parked('t2'));
    await untilStatus('t2-waiting', 'waiting');
    await db().query(`UPDATE runtime_runs SET finished_at = now() - interval '2 hours' WHERE id = $1`, [
      scoped('t2-waiting'),
    ]);
    const ids = ['t2-running', 't2-root', 't2-child', 't2-waiting'].map(scoped);

    await prune();

    expect(await history(ids)).toMatchObject({ runs: 4 });
    expect(await workflowStatus('t2-waiting')).toBe('PENDING');
    await http().post('/api/runs/t2-waiting/events').send({ topic: 't2', payload: {} }).expect(200);
    await untilStatus('t2-waiting', 'completed');
  }, 60_000);

  it('a run whose row reads ended while DBOS still holds its workflow pending keeps both, and is deleted once DBOS ends it', async () => {
    await start('t3', parked('t3'));
    await untilStatus('t3', 'waiting');
    const [wait] = (
      await db().query<{ topic: string }>(
        `SELECT COALESCE(delivery_topic, waiting_topic) AS topic FROM runtime_run_steps WHERE run_id = $1 AND waiting_topic IS NOT NULL`,
        [scoped('t3')],
      )
    ).rows;
    await db().query(
      `UPDATE runtime_runs SET status = 'error', error = 'reaped', finished_at = now() - interval '2 hours' WHERE id = $1`,
      [scoped('t3')],
    );

    const held = await prune();

    expect(held.heldByDbos).toBe(1);
    expect(await history([scoped('t3')])).toMatchObject({ runs: 1 });
    expect(await workflowStatus('t3')).toBe('PENDING');

    await limits.app.get(DbosRuntime).sendEvent(scoped('t3'), wait!.topic, {});
    await until(async () => (await workflowStatus('t3')) === 'SUCCESS', 't3 ending in DBOS');
    await until(async () => (await statusOf('t3')) === 'completed', 't3 completed');
    await age(['t3']);
    const ended = await prune();

    expect(ended.deleted).toBe(1);
    expect(await history([scoped('t3')])).toMatchObject({ runs: 0, steps: 0 });
    expect(await workflowStatus('t3')).toBeNull();
  }, 60_000);

  it("a workflow's latest completed run outlives the age: GET /api/runs/samples still returns it and Test this branch takes its trigger as the payload, its DBOS record is gone, and the older run is deleted", async () => {
    const wf = await deploy(doc('t4'));
    await run('t4-older', doc('t4'), { workflow_id: wf, trigger_payload: { n: 1 } }).expect(201);
    await run('t4-newer', doc('t4'), { workflow_id: wf, trigger_payload: { n: 2 } }).expect(201);
    await age(['t4-older', 't4-newer']);

    const pass = await prune();

    expect(pass).toMatchObject({ deleted: 1, forgotten: 1 });
    expect(await statusOf('t4-older')).toBeUndefined();
    expect(await workflowStatus('t4-older')).toBeNull();
    expect(await statusOf('t4-newer')).toBe('completed');
    expect(await workflowStatus('t4-newer')).toBeNull();
    const sample = await http().get(`/api/runs/samples?workflow_id=${wf}`).expect(200);
    expect(sample.body.sample).toMatchObject({ run_id: 't4-newer', outputs: { trigger: { n: 2 } } });

    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: doc('t4-lane'), branch: 'lane' })
      .expect(201);
    const review = await http()
      .post(`/api/workflows/${wf}/reviews`)
      .send({ source_branch: 'lane', target_branch: 'main', title: 'lane' })
      .expect(201);
    await http().post(`/api/workflows/${wf}/reviews/${review.body.id}/test`).send({}).expect(201);
    const sides = await db().query<{ outputs: { trigger?: unknown } }>(
      `SELECT outputs FROM runtime_runs WHERE review_id = $1`,
      [review.body.id],
    );
    expect(sides.rows.map((side) => side.outputs.trigger)).toEqual([{ n: 2 }, { n: 2 }]);
  }, 60_000);

  it('a completed run with no workflow (POST /api/runs) and a run of a deleted workflow are deleted past the age', async () => {
    await http()
      .post('/api/runs')
      .send({
        run_id: 't5-none',
        plan: {
          id: 't5',
          nodes: [
            { kind: 'action', id: 'a', actionId: 'text.concat', props: { texts: ['a'], separator: '' } },
          ],
        },
      })
      .expect(201);
    const wf = await deploy(doc('t5'));
    await run('t5-deleted', doc('t5'), { workflow_id: wf }).expect(201);
    await http().delete(`/api/workflows/${wf}`).expect(200);
    const rows = await db().query<{ workflow_id: string | null; status: string }>(
      `SELECT workflow_id, status FROM runtime_runs WHERE id = ANY($1) ORDER BY id`,
      [[scoped('t5-deleted'), scoped('t5-none')]],
    );
    expect(rows.rows).toEqual([
      { workflow_id: null, status: 'completed' },
      { workflow_id: null, status: 'completed' },
    ]);
    await age(['t5-none', 't5-deleted']);

    const pass = await prune();

    expect(pass.deleted).toBe(2);
    expect(await history([scoped('t5-none'), scoped('t5-deleted')])).toMatchObject({ runs: 0, steps: 0 });
  }, 60_000);

  it("the two runs an open review's last test shows keep their rows and lose their DBOS records; once the review is merged they go, and the protected-branch gate still refuses the failing test", async () => {
    const wf = await deploy(doc('t6'));
    const branchWith = async (name: string, workflow: Record<string, unknown>): Promise<string> => {
      await http().post(`/api/workflows/${wf}/branches`).send({ name }).expect(201);
      await http()
        .post(`/api/workflows/${wf}/commit`)
        .send({ workflow_ir: workflow, branch: name })
        .expect(201);
      return (
        await http()
          .post(`/api/workflows/${wf}/reviews`)
          .send({ source_branch: name, target_branch: 'main', title: name })
          .expect(201)
      ).body.id as string;
    };
    const approve = (review: string) =>
      http()
        .post(`/api/workflows/${wf}/reviews/${review}/approve`)
        .send({ decision: 'approved' })
        .expect(201);
    const merge = (review: string) => http().post(`/api/workflows/${wf}/reviews/${review}/merge`);
    const test = async (review: string) =>
      (await http().post(`/api/workflows/${wf}/reviews/${review}/test`).send({}).expect(201)).body as {
        verdict: string;
        base: { run_id: string };
        head: { run_id: string };
      };

    const good = await branchWith('good', doc('t6-good'));
    const goodTest = await test(good);
    expect(goodTest.verdict).toBe('green');
    const bad = await branchWith('bad', failing());
    await http()
      .patch(`/api/workflows/${wf}/branches/main/protection`)
      .send({ is_protected: true })
      .expect(200);
    await approve(bad);
    const badTest = await test(bad);
    expect(badTest.verdict).toBe('red');
    await run('t6-sample', doc('t6'), { workflow_id: wf }).expect(201);
    const sides = [goodTest.base, goodTest.head, badTest.base, badTest.head].map((side) => side.run_id);
    await age(sides);

    const open = await prune();

    expect(open.forgotten).toBe(4);
    expect(await history(sides.map(scoped))).toMatchObject({ runs: 4 });
    expect(await durable(sides.map(scoped))).toEqual({ workflows: 0, ops: 0, notifications: 0 });
    for (const side of sides) {
      const shown = await http().get(`/api/runs/${side}`).expect(200);
      expect(shown.body.status).toMatch(/^(completed|error)$/);
    }
    expect((await merge(bad).expect(400)).body.detail).toContain('pre-merge test');

    await http().post(`/api/workflows/${wf}/reviews/${bad}/close`).send({}).expect(201);
    const closed = await prune();
    expect(closed.deleted).toBe(2);
    expect(await history([badTest.base.run_id, badTest.head.run_id].map(scoped))).toMatchObject({ runs: 0 });
    expect(await history([goodTest.base.run_id, goodTest.head.run_id].map(scoped))).toMatchObject({
      runs: 2,
    });
    const again = (
      await http()
        .post(`/api/workflows/${wf}/reviews`)
        .send({ source_branch: 'bad', target_branch: 'main', title: 'bad again' })
        .expect(201)
    ).body.id as string;
    await approve(again);
    expect((await merge(again).expect(400)).body.detail).toContain('pre-merge test');

    await approve(good);
    expect((await merge(good).expect(201)).body.status).toBe('merged');
    const merged = await prune();
    expect(merged.deleted).toBe(2);
    expect(await history(sides.map(scoped))).toMatchObject({ runs: 0 });
  }, 90_000);

  it('retention never waits on a run another transaction holds: the pass returns while the lock is held, that tree is left, and the next pass deletes it', async () => {
    await run('t7', ir([say('a')], [])).expect(201);
    await age(['t7']);
    const holder = new Client({ connectionString: limits.url });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM runtime_runs WHERE id = $1 FOR NO KEY UPDATE`, [scoped('t7')]);
      const behind = await pidOf(holder);
      let over = false;
      const pass = prune().finally(() => (over = true));
      pass.catch(() => undefined);
      const neverWaits = async (): Promise<RetentionResult> => {
        while (!over) {
          const { rows } = await db().query<{ query: string }>(
            `SELECT query FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`,
            [behind],
          );
          if (rows.length > 0) throw new Error(`the pass waited on the held run: ${rows[0]!.query}`);
          await new Promise((r) => setTimeout(r, 10));
        }
        return pass;
      };
      const held = await neverWaits();

      expect(held).toMatchObject({ deleted: 0, skipped: 1 });
      expect(await statusOf('t7')).toBe('completed');
    } finally {
      await holder.query('COMMIT');
      await holder.end();
    }

    expect(await prune()).toMatchObject({ deleted: 1, skipped: 0 });
    expect(await statusOf('t7')).toBeUndefined();
  }, 60_000);

  it("a workflow delete while retention is deleting one of its runs waits only for that tree's commit, and neither fails", async () => {
    const wf = await deploy(doc('t8'));
    await run('t8', doc('t8'), { workflow_id: wf }).expect(201);
    await run('t8-sample', doc('t8'), { workflow_id: wf }).expect(201);
    await age(['t8']);
    const locker = new Client({ connectionString: limits.url });
    await locker.connect();
    let pass: Promise<RetentionResult> | undefined;
    let deleted: Promise<request.Response> | undefined;
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE runtime_blobs IN ACCESS EXCLUSIVE MODE');
      const inTree = queuedBehind(
        /^DELETE FROM runtime_blobs /,
        (params) => (params[0] as string[]).includes(scoped('t8')),
        await pidOf(locker),
      );
      pass = prune();
      const passing = await inTree;
      const behindTree = queuedBehind(/^DELETE FROM workflows WHERE /, (params) => params[0] === wf, passing);
      deleted = http()
        .delete(`/api/workflows/${wf}`)
        .then((res) => res);
      await behindTree;
    } finally {
      await locker.query('COMMIT');
      await locker.end();
    }

    expect(await pass).toMatchObject({ deleted: 1, skipped: 0 });
    expect((await deleted).status).toBe(200);
    expect(await statusOf('t8')).toBeUndefined();
    expect(
      (await db().query(`SELECT workflow_id FROM runtime_runs WHERE id = $1`, [scoped('t8-sample')])).rows,
    ).toEqual([{ workflow_id: null }]);
  }, 60_000);

  it('RUN_HISTORY_MAX_AGE_HOURS=0 deletes nothing', async () => {
    await run('t9', ir([say('a')], [])).expect(201);
    await age(['t9'], 100_000);
    jest.spyOn(retention(), 'maxAgeHours', 'get').mockReturnValue(0);

    expect(await prune()).toEqual({ deleted: 0, forgotten: 0, heldByDbos: 0, skipped: 0 });
    expect(await statusOf('t9')).toBe('completed');
    expect(await workflowStatus('t9')).toBe('SUCCESS');
  }, 60_000);

  it('a pass stops at its signal between trees', async () => {
    const ids = ['t10-a', 't10-b', 't10-c'];
    for (const id of ids) await run(id, ir([say('a')], [])).expect(201);
    await age(ids);
    const stop = new AbortController();
    const service = retention() as unknown as { settleTree: (...args: unknown[]) => Promise<string> };
    const settleTree = service.settleTree.bind(service);
    jest.spyOn(service, 'settleTree').mockImplementation(async (...args) => {
      const outcome = await settleTree(...args);
      stop.abort();
      return outcome;
    });

    expect(await prune(stop.signal)).toMatchObject({ deleted: 1 });
    expect(await statusOf('t10-a')).toBeUndefined();
    for (const id of ['t10-b', 't10-c']) {
      expect([id, await statusOf(id), await workflowStatus(id)]).toEqual([id, 'completed', 'SUCCESS']);
    }
  }, 60_000);

  it('a pass asked for while another runs has only what is left of its budget, counted from when it was asked for', async () => {
    await run('t16', ir([say('a')], [])).expect(201);
    await age(['t16']);
    const realSetTimeout = global.setTimeout;
    // Each pass's budget runs out when the test spends it, so no load can spend it before the first pass is held.
    const budgets: Array<() => void> = [];
    const locker = new Client({ connectionString: limits.url });
    await locker.connect();
    let first: Promise<RetentionResult> | undefined;
    let queued: Promise<RetentionResult> | undefined;
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE runtime_blobs IN ACCESS EXCLUSIVE MODE');
      const inTree = queuedBehind(
        /^DELETE FROM runtime_blobs /,
        (params) => (params[0] as string[]).includes(scoped('t16')),
        await pidOf(locker),
      );
      jest.spyOn(global, 'setTimeout').mockImplementation((fn: () => void, ms?: number) => {
        if (ms !== 600_000) return realSetTimeout(fn, ms);
        budgets.push(fn);
        return realSetTimeout(() => undefined, 0);
      });
      first = prune();
      await inTree;
      queued = prune();
      expect(budgets).toHaveLength(2);
      budgets.forEach((spend) => spend());
    } finally {
      await locker.query('COMMIT');
      await locker.end();
    }

    expect(await first).toMatchObject({ deleted: 0 });
    expect(await queued).toEqual({ deleted: 0, forgotten: 0, heldByDbos: 0, skipped: 0 });
    expect(await statusOf('t16')).toBe('completed');
    jest.restoreAllMocks();
    expect(await prune()).toMatchObject({ deleted: 1 });
  }, 60_000);

  it("a stop while a large tree's steps are being deleted rolls that tree back whole", async () => {
    const root = scoped('t11');
    await insertRun(root, 'completed');
    await db().query(
      `INSERT INTO runtime_run_steps (id, run_id, step_key, node_id, kind, status)
       SELECT gen_random_uuid(), $1, 's' || g, 'n', 'action', 'completed' FROM generate_series(1, 20000) g`,
      [root],
    );
    const holder = new Client({ connectionString: limits.url });
    await holder.connect();
    const stop = new AbortController();
    let pass: Promise<RetentionResult> | undefined;
    const query = EntityManager.prototype.query;
    let chunksAfterStop = 0;
    jest.spyOn(EntityManager.prototype, 'query').mockImplementation(function (
      this: EntityManager,
      text: string,
      params?: Parameters<EntityManager['query']>[1],
    ) {
      if (stop.signal.aborted && text.startsWith('DELETE FROM runtime_run_steps')) chunksAfterStop++;
      return query.call(this, text, params);
    });
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT 1 FROM runtime_run_steps WHERE id = (SELECT id FROM runtime_run_steps WHERE run_id = $1 ORDER BY id DESC LIMIT 1) FOR UPDATE`,
        [root],
      );
      pass = prune(stop.signal);
      expect(
        await waitingIn(db(), /^DELETE FROM runtime_run_steps /, { behind: await pidOf(holder) }),
      ).toHaveLength(1);
      stop.abort();
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }

    expect(await pass).toMatchObject({ deleted: 0 });
    expect(chunksAfterStop).toBe(0);
    expect(await history([root])).toMatchObject({ runs: 1, steps: 20_000 });
  }, 60_000);

  it('a resend whose run is deleted between its admission and its re-arm is refused 409 run_exists and starts no workflow', async () => {
    const workflow = ir([callStep(fixture.base, 't12')], []);
    await run('t12', workflow).expect(201);
    expect(fixture.count('/t12')).toBe(1);
    await age(['t12']);
    const recorder = limits.app.get(RunRecorderService);
    const admitted = recorder.runsAdmitted.bind(recorder);
    let pruned: RetentionResult | undefined;
    jest.spyOn(recorder, 'runsAdmitted').mockImplementationOnce(async (...args) => {
      const result = await admitted(...args);
      pruned = await prune();
      return result;
    });

    const resend = await run('t12', workflow);

    expect(pruned).toMatchObject({ deleted: 1 });
    expect([resend.status, resend.body.code]).toEqual([409, 'run_exists']);
    expect(fixture.count('/t12')).toBe(1);
    expect(await workflowStatus('t12')).toBeNull();
    expect(await statusOf('t12')).toBeUndefined();
  }, 60_000);

  it("each tree is judged by DBOS's answer under its own locks, not the batch's: a workflow ended since is deleted with its rows, and one live since keeps both", async () => {
    await run('t15-ended', ir([say('a')], [])).expect(201);
    await start('t15-live', parked('t15'));
    await untilStatus('t15-live', 'waiting');
    await db().query(
      `UPDATE runtime_runs SET status = 'error', error = 'reaped', finished_at = now() WHERE id = $1`,
      [scoped('t15-live')],
    );
    await age(['t15-ended', 't15-live']);
    const engine = limits.app.get(DbosRuntime);
    jest
      .spyOn(engine, 'workflowStates')
      .mockResolvedValueOnce(new Map([[scoped('t15-live'), 'ended' as const]]));

    const pass = await prune();

    expect(pass).toMatchObject({ deleted: 1, heldByDbos: 1 });
    expect([await statusOf('t15-ended'), await workflowStatus('t15-ended')]).toEqual([undefined, null]);
    expect([await statusOf('t15-live'), await workflowStatus('t15-live')]).toEqual(['error', 'PENDING']);
    const [wait] = (
      await db().query<{ topic: string }>(
        `SELECT COALESCE(delivery_topic, waiting_topic) AS topic FROM runtime_run_steps WHERE run_id = $1 AND waiting_topic IS NOT NULL`,
        [scoped('t15-live')],
      )
    ).rows;
    await engine.sendEvent(scoped('t15-live'), wait!.topic, {});
    await until(async () => (await workflowStatus('t15-live')) === 'SUCCESS', 't15-live ending in DBOS');
  }, 60_000);

  it('a resend of an ended run starts under its run lock, so a pass meanwhile leaves that tree and the run never runs again', async () => {
    const workflow = ir([callStep(fixture.base, 't13')], []);
    const first = await run('t13', workflow).expect(201);
    await age(['t13']);
    const engine = limits.app.get(DbosRuntime);
    const startDurably = engine.startDurably.bind(engine);
    let pruned: RetentionResult | undefined;
    jest.spyOn(engine, 'startDurably').mockImplementationOnce(async (...args) => {
      pruned = await prune();
      return startDurably(...args);
    });

    const resend = await run('t13', workflow).timeout(15_000);

    expect(pruned).toMatchObject({ deleted: 0, skipped: 1 });
    expect([resend.status, resend.body.outputs]).toEqual([201, first.body.outputs]);
    expect(fixture.count('/t13')).toBe(1);
    expect(await prune()).toMatchObject({ deleted: 1 });
    expect([await statusOf('t13'), await workflowStatus('t13')]).toEqual([undefined, null]);
  }, 60_000);

  it("a resend of an ended run takes DBOS's answer while its run is locked, so a pass right after cannot leave it waiting on a deleted workflow", async () => {
    const workflow = ir([callStep(fixture.base, 't14')], []);
    const first = await run('t14', workflow).expect(201);
    await age(['t14']);
    const engine = limits.app.get(DbosRuntime);
    const startDurably = engine.startDurably.bind(engine);
    let pruned: RetentionResult | undefined;
    jest.spyOn(engine, 'startDurably').mockImplementationOnce(async (...args) => {
      const started = await startDurably(...args);
      return {
        result: async () => {
          pruned = await prune();
          return started.result();
        },
      };
    });

    const resend = await run('t14', workflow).timeout(15_000);

    expect(pruned).toMatchObject({ deleted: 0, skipped: 1 });
    expect([resend.status, resend.body.outputs]).toEqual([201, first.body.outputs]);
    expect(fixture.count('/t14')).toBe(1);
  }, 60_000);
});

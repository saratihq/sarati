import { Client, Pool } from 'pg';

import { ir, irNode } from './support/golden-docs';
import { chain, HitFixture, MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase, withDatabase } from './support/test-db';

interface StepRow {
  step_key: string;
  status: string;
  error: string | null;
  attempts: number;
  failed_tries: number;
  strikes: number;
}

/** The service, a process of its own with DBOS on, stopped and ended while a step of it is between or in its tries. */
describe('the tries of a step over a restart (e2e, DBOS on)', () => {
  const fixture = new HitFixture();
  let databaseUrl = '';
  let db: Pool;
  let dbos: Client;
  let service: ServiceProcess;

  const boot = async () => {
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
  };

  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(`${service.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as Record<string, unknown>;
  };

  const start = (runId: string, nodes: unknown[], edges: unknown[] = []) =>
    post('/api/runs/async', { run_id: runId, workflow_ir: ir(nodes, edges) });

  /** A step that sends one request a try to `/<path>`, `maxAttempts` times in all. */
  const tries = (id: string, maxAttempts: number, backoffMs: number, path = id) =>
    irNode(id, 'http.send_request', {
      ...{ method: 'POST', url: `${fixture.base}/${path}`, body: {}, onError: 'continue' },
      retry: { maxAttempts, backoffMs },
    });

  /** Deploys a workflow of `steps`, one after the other, and answers the step that calls it. */
  const callable = async (name: string, steps: Array<ReturnType<typeof irNode>>) => {
    const trigger = irNode('trigger', 'orchestr:tool_trigger', {
      ...{ tool_name: name, description: name, inputs: [] },
    });
    const drawn = ir([trigger, ...steps], chain(['trigger', ...steps.map(({ id }) => id)]));
    const { workflow_id } = await post('/api/deploy', { workflow_json: { ...drawn, name } });
    return irNode('call', 'orchestr:call_workflow', { workflow_id });
  };

  const stepsOf = async (runId: string): Promise<Record<string, Omit<StepRow, 'step_key'>>> => {
    const { rows } = await db.query<StepRow>(
      `SELECT s.step_key, s.status, s.error, s.attempts, s.failed_tries, s.strikes
         FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id WHERE r.id = $1 OR r.parent_run_id = $1`,
      [`${MOCK_USER_ID}:${runId}`],
    );
    return Object.fromEntries(rows.map(({ step_key, ...step }) => [step_key, step]));
  };

  const failed = (runId: string, stepKey: string, n: number) =>
    until(async () => (await stepsOf(runId))[stepKey]?.failed_tries === n, `${stepKey} failed ${n} time(s)`);

  const completes = (runId: string) =>
    until(async () => {
      const { rows } = await db.query<{ status: string }>(`SELECT status FROM runtime_runs WHERE id = $1`, [
        `${MOCK_USER_ID}:${runId}`,
      ]);
      return rows[0]?.status === 'completed';
    }, `${runId} completed`);

  beforeAll(async () => {
    await fixture.listen();
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Pool({ connectionString: databaseUrl });
    await boot();
    dbos = new Client({
      connectionString: withDatabase(databaseUrl, `${new URL(databaseUrl).pathname.slice(1)}_dbos`),
    });
    await dbos.connect();
  }, 120_000);

  afterAll(async () => {
    fixture.releaseAll();
    await service.crash();
    await db.end();
    await dbos.end();
    await fixture.close();
  }, 30_000);

  it('count on, each loop round’s and each called workflow’s of its own, and the next still waits its time', async () => {
    ['/round-0', '/round-1', '/inner', '/waits'].forEach((path) => fixture.fail(path));
    await start('calls', [await callable('called', [tries('inner', 3, 5_000)])]);
    await start(
      'loops',
      [
        irNode('loop', 'orchestr:loop', {
          mode: 'while',
          condition: { left: '{{loopRound}}', op: 'lt', right: 1 },
          max_iterations: 2,
        }),
        tries('asks', 3, 5_000, 'round-{{loopRound}}'),
      ],
      chain(['loop', 'asks']),
    );
    await Promise.all([failed('loops', 'loop#0/asks', 2), failed('calls', 'inner', 2)]);
    await start('waits', [tries('waits', 2, 15_000)]);
    await failed('waits', 'waits', 1);
    const since = Date.now();
    expect(['/round-0', '/inner', '/waits'].map((path) => fixture.count(path))).toEqual([2, 2, 1]);

    await service.terminate();
    await boot();
    await fixture.untilHit('/waits', 2);
    expect(Date.now() - since).toBeGreaterThan(14_000);

    await Promise.all(['calls', 'loops', 'waits'].map(completes));
    expect(['/round-0', '/round-1', '/inner', '/waits'].map((path) => fixture.count(path))).toEqual([
      3, 3, 3, 2,
    ]);
    const spent = { status: 'error', attempts: 3 };
    expect(await stepsOf('loops')).toMatchObject({ 'loop#0/asks': spent, 'loop#1/asks': spent });
    expect(await stepsOf('calls')).toMatchObject({ inner: spent });
  }, 180_000);

  it('are all made though the service goes down again and again while the step waits for its next, and one at work then counts', async () => {
    fixture.failOnce('/between');
    fixture.hold('/between');
    await start('between', [tries('between', 3, 60_000)]);
    await failed('between', 'between', 1);
    const nextTryIn = (wait: string) =>
      db.query(
        `UPDATE runtime_run_steps SET next_try_at = now() + $1::interval WHERE step_key = 'between' AND next_try_at IS NOT NULL`,
        [wait],
      );
    for (let down = 1; down <= 3; down++) {
      await service.crash();
      expect((await nextTryIn('1 hour')).rowCount).toBe(1);
      await boot();
    }
    expect(fixture.count('/between')).toBe(1);
    expect(await stepsOf('between')).toMatchObject({ between: { status: 'running', strikes: 0 } });
    await service.crash();
    expect((await nextTryIn('0')).rowCount).toBe(1);
    await boot();
    await fixture.untilHit('/between', 2);
    await service.crash();
    await boot();
    await fixture.untilHit('/between', 3);
    expect(await stepsOf('between')).toMatchObject({ between: { status: 'running', strikes: 1 } });
    fixture.release('/between');
    await completes('between');
    expect(await stepsOf('between')).toMatchObject({ between: { status: 'completed', attempts: 2 } });
  }, 180_000);

  it('are made again when cut off, so a step on its last one still makes it', async () => {
    fixture.failOnce('/cut');
    fixture.hold('/cut');
    await start('cut', [tries('cut', 2, 1_000)]);
    for (let cut = 2; cut <= 3; cut++) {
      await fixture.untilHit('/cut', cut);
      await service.crash();
      await boot();
    }
    await fixture.untilHit('/cut', 4);
    fixture.release('/cut');
    await completes('cut');
    expect(fixture.count('/cut')).toBe(4);
    expect(await stepsOf('cut')).toMatchObject({
      cut: { status: 'completed', error: null, attempts: 2, failed_tries: 1 },
    });
  }, 180_000);

  it('begin anew for steps that had ended, when the workflow they are in starts over', async () => {
    fixture.hold('/after');
    const steps = [tries('worse', 2, 1_000), tries('better', 2, 1_000), tries('after', 2, 0)];
    ['/worse', '/better'].forEach((path) => fixture.failOnce(path));
    await start('over', [await callable('over', steps)]);
    await fixture.untilHit('/after');
    const twice = { status: 'completed', attempts: 2, failed_tries: 1 };
    expect(await stepsOf('over')).toMatchObject({ worse: twice, better: twice });
    fixture.fail('/worse');
    await service.crash();
    await boot();
    await fixture.untilHit('/after', 2);
    expect(['/worse', '/better'].map((path) => fixture.count(path))).toEqual([4, 3]);
    expect(await stepsOf('over')).toMatchObject({
      worse: { status: 'error', attempts: 2, failed_tries: 2 },
      better: { status: 'completed', attempts: 1, failed_tries: 0 },
    });
    fixture.release('/after');
    await completes('over');
  }, 180_000);

  it('are over once all have failed, also when the service ends before the run took note of it', async () => {
    fixture.fail('/spent');
    await start('spent', [tries('spent', 2, 5_000)]);
    await failed('spent', 'spent', 1);
    // No step's end can be taken note of while this holds.
    await dbos.query('BEGIN');
    await dbos.query('LOCK TABLE dbos.operation_outputs IN SHARE ROW EXCLUSIVE MODE');
    await failed('spent', 'spent', 2);
    const [{ spent: before }] = [await stepsOf('spent')];
    expect(before).toMatchObject({ status: 'running', error: expect.stringContaining('500') });
    await service.crash();
    await dbos.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`,
    );
    await dbos.query('ROLLBACK');

    await boot();
    await completes('spent');
    expect(fixture.count('/spent')).toBe(2);
    expect(await stepsOf('spent')).toMatchObject({
      spent: { status: 'error', error: before!.error, attempts: 2 },
    });
  }, 180_000);
});

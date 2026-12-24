import { createServer, type AddressInfo } from 'node:net';

import { Client } from 'pg';

import { TOO_MUCH_TOGETHER } from '../src/dbos/launch-guard';
import { ir, irEdge, irNode } from './support/golden-docs';
import { deploy } from './support/golden-outcome';
import { MOCK_USER_ID } from './support/limits-fixture';
import { bootService, startService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const TOPIC = 'approval';
const APPROVE = { kind: 'waitForEvent', id: 'approve', topic: TOPIC, timeoutMs: 600_000 };
const ENDED = 'was ended before the launch';
const returning = (id: string, bytes: number, onError?: string) => ({
  kind: 'code',
  id,
  language: 'js',
  code: `return 'x'.repeat(${bytes});`,
  ...(onError ? { onError } : {}),
});

/** What a start does with the runs it would take up, after a stop and after starts that failed (child process, DBOS on, mock auth). */
describe('a start with more unfinished runs than fit in memory (e2e)', () => {
  let db: Client;
  let dbos: Client;
  let databaseUrl: string;
  let service: ServiceProcess | undefined;
  let bootedWith = 0;

  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${service!.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  async function eventually(done: () => Promise<boolean>, what: string): Promise<void> {
    for (let i = 0; i < 300; i++) {
      if (await done()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`never saw ${what}\n${service?.log().slice(-4_000) ?? ''}`);
  }

  const boot = async (max: number): Promise<void> => {
    bootedWith = max;
    service = await bootService({
      service: THIS_SERVICE,
      databaseUrl,
      env: { UNFINISHED_RUNS_MAX_BYTES: String(max) },
    });
    // The last line of a start: every test below reads what came before it.
    await service.logged('Nest application successfully started');
  };

  const failedStarts = async (): Promise<number> =>
    (await db.query<{ n: number }>(`SELECT unsettled_starts AS n FROM instance_state`)).rows[0]!.n;

  const run = async (runId: string): Promise<{ status: string; error: string | null }> =>
    (
      await db.query<{ status: string; error: string | null }>(
        `SELECT status, error FROM runtime_runs WHERE id = $1`,
        [`${MOCK_USER_ID}:${runId}`],
      )
    ).rows[0]!;

  const statuses = async (...runIds: string[]): Promise<string[]> =>
    Promise.all(runIds.map(async (runId) => (await run(runId)).status));

  const stored = async (runId: string): Promise<string> =>
    (
      await dbos.query<{ status: string }>(
        `SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`,
        [`${MOCK_USER_ID}:${runId}`],
      )
    ).rows[0]!.status;

  const endedHere = (): number => service!.log().split(ENDED).length - 1;

  const park = async (
    runId: string,
    bytes: number,
    nodes: unknown[] = [],
    after: unknown[] = [],
  ): Promise<void> => {
    const started = await post('/api/runs/async', {
      run_id: runId,
      plan: { id: `plan-${runId}`, nodes: [...nodes, APPROVE, ...after] },
      trigger_payload: { text: 'x'.repeat(bytes) },
    });
    expect(started.status).toBe(201);
    await eventually(async () => (await run(runId)).status === 'waiting', `${runId} parked`);
  };

  const finish = async (runId: string): Promise<void> => {
    expect((await post(`/api/runs/${runId}/events`, { topic: TOPIC, payload: {} })).status).toBe(200);
    await eventually(async () => (await run(runId)).status === 'completed', `${runId} completed`);
  };

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await boot(0);
    const sysUrl = new URL(databaseUrl);
    sysUrl.pathname = `${sysUrl.pathname}_dbos`;
    dbos = new Client({ connectionString: sysUrl.toString() });
    await dbos.connect();
  }, 90_000);

  // The one before leaves the maximum it ended with, and maybe no service.
  beforeEach(async () => {
    if (bootedWith === 0) return;
    await service!.crash();
    await boot(0);
  }, 90_000);

  afterAll(async () => {
    await service?.crash();
    await dbos?.end();
    await db.end();
  }, 30_000);

  it('ends none after a stop, saying what they hold; after a start that failed the largest and the run it called, until the rest fit twice the maximum; after a second in a row, once the maximum', async () => {
    const child = await deploy(
      service!.base,
      ir(
        [
          irNode('trigger', 'orchestr:tool_trigger', { tool_name: 'nap', description: 'Sleeps', inputs: [] }),
          irNode('gate', 'orchestr:wait_for_duration', { amount: 10, unit: 'minutes' }),
        ],
        [irEdge('trigger', 'gate')],
      ),
    );
    const called = async (): Promise<Array<{ status: string; error: string | null }>> =>
      (
        await db.query<{ status: string; error: string | null }>(
          `SELECT status, error FROM runtime_runs WHERE workflow_id = $1`,
          [child],
        )
      ).rows;
    const large = await post('/api/runs/from-ir', {
      run_id: 'large',
      await_ms: 0,
      workflow_ir: ir([irNode('call', 'orchestr:call_workflow', { workflow_id: child })], []),
      trigger_payload: { text: 'x'.repeat(1_900_000) },
    });
    expect(large.ok).toBe(true);
    await eventually(async () => (await called())[0]?.status === 'waiting', 'the called run parked');
    await park('middle', 1_000_000);
    await park('small', 10);
    expect(await failedStarts()).toBe(1);

    // A stop with runs waiting outlasts any grace, so what stops the service in the end is a kill.
    process.kill(service!.pid, 'SIGTERM');
    await eventually(async () => (await failedStarts()) === 0, 'the stop recorded');
    await service!.crash();
    await boot(1_000_000);

    expect(endedHere()).toBe(0);
    expect(service!.log()).toContain('The 3 unfinished runs hold at least 5.6 MB');
    expect(await statuses('middle', 'small')).toEqual(['waiting', 'waiting']);
    expect(['running', 'waiting']).toContain((await run('large')).status);
    expect(await failedStarts()).toBe(1);
    // Those taken up count, so a new one is refused.
    const refused = await post('/api/runs/async', {
      run_id: 'new',
      plan: { id: 'plan-new', nodes: [APPROVE] },
    });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ limit: 'instance.unfinished_bytes' });

    await service!.crash();
    await boot(1_500_000);

    expect(endedHere()).toBe(1);
    expect(await run('large')).toEqual({ status: 'error', error: TOO_MUCH_TOGETHER });
    expect(await stored('large')).toBe('CANCELLED');
    for (const row of await called()) expect(row).toEqual({ status: 'error', error: TOO_MUCH_TOGETHER });
    expect(await statuses('middle', 'small')).toEqual(['waiting', 'waiting']);
    expect(await failedStarts()).toBe(2);

    await service!.crash();
    await boot(1_500_000);

    expect(endedHere()).toBe(1);
    expect(await run('middle')).toEqual({ status: 'error', error: TOO_MUCH_TOGETHER });
    expect(await statuses('small')).toEqual(['waiting']);

    await service!.crash();
    await boot(1_500_000);

    expect(endedHere()).toBe(0);
    await finish('small');
  }, 240_000);

  it('goes on with every run that waited through an upgrade, whatever they hold, and answers one sent again', async () => {
    const pay = [{ kind: 'code', id: 'pay', language: 'js', code: "return 'paid';" }];
    await park('kept-large', 10, [returning('collected', 900_000)], pay);
    await park('kept-middle', 10, [returning('collected', 300_000)], pay);
    await park('kept-small', 10, [returning('collected', 100)], pay);

    await service!.crash();
    await db.query('UPDATE instance_state SET unsettled_starts = 0');
    await boot(1_000_000);

    expect(await statuses('kept-large', 'kept-middle', 'kept-small')).toEqual([
      'waiting',
      'waiting',
      'waiting',
    ]);
    const again = { run_id: 'kept-large', plan: { id: 'plan-kept-large', nodes: [APPROVE] } };
    expect((await post('/api/runs/async', { ...again, run_id: 'one-more' })).status).toBe(429);
    expect((await post('/api/runs/async', again)).status).toBe(201);
    for (const runId of ['kept-large', 'kept-middle', 'kept-small']) await finish(runId);
  }, 120_000);

  it('goes on with a run waiting inside a workflow it called, which runs again whole, though others have filled the memory', async () => {
    const child = await deploy(
      service!.base,
      ir(
        [
          irNode('trigger', 'orchestr:tool_trigger', {
            tool_name: 'fetch',
            description: 'Fetches',
            inputs: [],
          }),
          irNode('fetched', 'orchestr:code', { language: 'js', code: "return 'x'.repeat(400000);" }),
          irNode('gate', 'orchestr:wait_for_duration', { amount: 10, unit: 'minutes' }),
        ],
        [irEdge('trigger', 'fetched'), irEdge('fetched', 'gate')],
      ),
    );
    const started = await post('/api/runs/from-ir', {
      run_id: 'calling',
      await_ms: 0,
      workflow_ir: ir([irNode('call', 'orchestr:call_workflow', { workflow_id: child })], []),
    });
    expect(started.ok).toBe(true);
    // Its Wait starts anew each time it runs.
    const sleepsUntil = async (): Promise<number> => {
      const { rows } = await db.query<{ until: Date }>(
        `SELECT s.waiting_timeout_at AS until FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id
          WHERE r.workflow_id = $1 AND s.step_key = 'gate' AND s.waiting_timeout_at IS NOT NULL`,
        [child],
      );
      return rows[0]?.until.getTime() ?? 0;
    };
    await eventually(async () => (await sleepsUntil()) > 0, 'the called run parked');
    const first = await sleepsUntil();
    await park('beside-1', 10, [returning('collected', 700_000)]);
    await park('beside-2', 10, [returning('collected', 700_000)]);

    await service!.crash();
    await db.query('UPDATE instance_state SET unsettled_starts = 0');
    await boot(1_000_000);

    await eventually(async () => (await sleepsUntil()) > first, 'the called run parked again');
    expect((await run('calling')).error).toBeNull();
    expect((await post('/api/runs/calling/cancel', {})).ok).toBe(true);
    for (const runId of ['beside-1', 'beside-2']) await finish(runId);
  }, 120_000);

  it('lets a run call a workflow however many small runs wait beside it', async () => {
    const child = await deploy(
      service!.base,
      ir(
        [
          irNode('trigger', 'orchestr:tool_trigger', {
            tool_name: 'one',
            description: 'Answers',
            inputs: [],
          }),
          irNode('answer', 'orchestr:code', { language: 'js', code: 'return 1;' }),
        ],
        [irEdge('trigger', 'answer')],
      ),
    );
    const waiting = irNode('approve', 'orchestr:wait_for_event', { topic: TOPIC, timeout_ms: 600_000 });
    const call = irNode('call', 'orchestr:call_workflow', { workflow_id: child });
    const started = await post('/api/runs/from-ir', {
      run_id: 'calls-later',
      await_ms: 0,
      workflow_ir: ir([waiting, call], [irEdge('approve', 'call')]),
    });
    expect(started.ok).toBe(true);
    await eventually(async () => (await run('calls-later')).status === 'waiting', 'the caller parked');
    const many = Array.from({ length: 20 }, (_, i) => `many-${i}`);
    for (const runId of many) await park(runId, 10);

    await service!.crash();
    await db.query('UPDATE instance_state SET unsettled_starts = 0');
    await boot(500_000);

    for (const runId of ['calls-later', ...many]) await finish(runId);
  }, 180_000);

  it('ends none after two starts whose port was in use', async () => {
    await park('port-large', 900_000);
    await park('port-small', 100_000);
    await service!.crash();
    await db.query('UPDATE instance_state SET unsettled_starts = 0');
    const inUse = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => inUse.listen(0, '127.0.0.1', resolve));
    const { port } = inUse.address() as AddressInfo;
    const env = { UNFINISHED_RUNS_MAX_BYTES: '500000' };
    try {
      for (const start of ['first', 'second']) {
        const failing = startService({ service: THIS_SERVICE, databaseUrl, env, port });
        await expect(failing.answered).rejects.toThrow('the service exited as it booted');
        expect(`${start}: ${failing.log()}`).toContain(
          `EADDRINUSE: address already in use 127.0.0.1:${port}`,
        );
      }
    } finally {
      await new Promise((resolve) => inUse.close(resolve));
    }
    await boot(500_000);

    expect(service!.log()).toContain('The 2 unfinished runs hold at least');
    expect(endedHere()).toBe(0);
    expect(await failedStarts()).toBe(1);
    for (const runId of ['port-large', 'port-small']) await finish(runId);
  }, 180_000);

  it('starts all the same, saying why, when it cannot look for a lock another session holds', async () => {
    await service!.crash();
    await dbos.query('BEGIN');
    await dbos.query('LOCK TABLE dbos.operation_outputs IN ACCESS EXCLUSIVE MODE');
    try {
      await boot(1_000_000);
      expect(service!.log()).toContain(
        "Couldn't look for runs that would stop this start: canceling statement due to lock timeout",
      );
    } finally {
      await dbos.query('ROLLBACK');
    }
  }, 120_000);

  it('counts what each run holds however small its data', async () => {
    const tiny = ['tiny-1', 'tiny-2', 'tiny-3'];
    for (const runId of tiny) await park(runId, 10);

    await service!.crash();
    await db.query('UPDATE instance_state SET unsettled_starts = 1');
    await boot(40_000);

    expect(endedHere()).toBe(1);
    expect((await statuses(...tiny)).sort()).toEqual(['error', 'waiting', 'waiting']);
    for (const runId of tiny) if ((await run(runId)).status === 'waiting') await finish(runId);
  }, 120_000);

  it('keeps a result it refused refused when the run is taken up again, though there is room now', async () => {
    await service!.crash();
    await boot(1_000_000);
    const results = ['first', 'second', 'third'].map((id) => returning(id, 700_000, 'continue'));
    await park('refused', 10, results);
    const steps = async () =>
      (
        await db.query<{ step_key: string; status: string; error: string | null; finished_at: Date }>(
          `SELECT step_key, status, error, finished_at FROM runtime_run_steps
            WHERE run_id = $1 AND step_key <> 'approve' ORDER BY step_key`,
          [`${MOCK_USER_ID}:refused`],
        )
      ).rows;
    const before = await steps();
    expect(before.map(({ error }) => error)).toEqual([
      null,
      null,
      expect.stringContaining('This step did its work, but its result was not kept'),
    ]);

    await service!.crash();
    await boot(0);
    await finish('refused');

    expect((await steps()).map(({ status, error }) => ({ status, error }))).toEqual(
      before.map(({ status, error }) => ({ status, error })),
    );
  }, 120_000);
});

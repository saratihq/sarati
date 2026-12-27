import { Client, Pool } from 'pg';

import { compileWorkflowIrDag, type ErrorOutputs } from '../src/compiler/compile-ir-dag';
import type { WorkflowIR } from '../src/ir/models';
import { failedNodeIdSql } from '../src/runs/run-failure';
import { ir, irNode } from './support/golden-docs';
import { edgeOn, HitFixture, MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase, withDatabase } from './support/test-db';

/** The service, a process of its own with DBOS on, killed at each point of a failure an error output handles. */
describe('a handled failure over a restart (e2e, DBOS on)', () => {
  const fixture = new HitFixture();
  let databaseUrl = '';
  let db: Pool;
  let dbos: Client;
  let service: ServiceProcess;

  const boot = async () => {
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
  };

  const post = async (path: string, body: unknown): Promise<void> => {
    const res = await fetch(`${service.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
  };

  const run = async (runId: string): Promise<{ status: string; outputs: Record<string, unknown> | null }> => {
    const { rows } = await db.query<{ status: string; outputs: Record<string, unknown> | null }>(
      `SELECT status, outputs FROM runtime_runs WHERE id = $1`,
      [`${MOCK_USER_ID}:${runId}`],
    );
    return rows[0]!;
  };

  const ends = (runId: string, status: string) =>
    until(async () => (await run(runId)).status === status, `${runId} ${status}`);

  const stepsOf = async (runId: string): Promise<Record<string, string>> => {
    const { rows } = await db.query<{ step_key: string; status: string }>(
      `SELECT step_key, status FROM runtime_run_steps WHERE run_id = $1`,
      [`${MOCK_USER_ID}:${runId}`],
    );
    return Object.fromEntries(rows.map(({ step_key, status }) => [step_key, status]));
  };

  /** What the steps after it read of each failed step its run went on from. */
  const handedOn = async (runId: string): Promise<unknown[]> => {
    const { rows } = await db.query<{ step_key: string; handed_on: unknown }>(
      `SELECT step_key, handed_on FROM runtime_run_steps WHERE run_id = $1 AND handed_on IS NOT NULL ORDER BY step_key`,
      [`${MOCK_USER_ID}:${runId}`],
    );
    return rows.map(({ step_key, handed_on }) => [step_key, handed_on]);
  };

  const parked = (runId: string) =>
    until(async () => {
      const { rows } = await db.query(
        `SELECT 1 FROM runtime_run_steps WHERE run_id = $1 AND waiting_topic IS NOT NULL`,
        [`${MOCK_USER_ID}:${runId}`],
      );
      return rows.length === 1;
    }, `${runId} waiting`);

  /** Ask; when that fails, ask another and wait for an approval; then send, and say who answered. */
  const drawn = (runId: string, retry?: Record<string, number>) => {
    const call = (id: string, more: Record<string, unknown> = {}) =>
      irNode(id, 'http.send_request', {
        method: 'POST',
        body: {},
        url: `${fixture.base}/${runId}/${id}`,
        ...more,
      });
    return ir(
      [
        call('ask', retry ? { retry } : {}),
        call('only'),
        call('other'),
        irNode('approve', 'orchestr:wait_for_event', { topic: 'approval', timeout_ms: 600_000 }),
        call('send'),
        irNode('say', 'text.concat', { texts: ['{{ask.status ?? other.status}}', '{{approve.by}}'] }),
      ],
      [
        edgeOn('ask', 'only'),
        edgeOn('ask', 'send'),
        edgeOn('ask', 'other', 0, 'error'),
        edgeOn('other', 'approve'),
        edgeOn('approve', 'send'),
        edgeOn('send', 'say'),
      ],
    );
  };

  const start = (runId: string, retry?: Record<string, number>) =>
    post('/api/runs/async', { run_id: runId, workflow_ir: drawn(runId, retry) });

  /** Kills the service while the run's first step is at work, and leaves the run as a release before error outputs were paths would have started it, where `kind` says so. */
  const cutOff = async (
    runId: string,
    kind: ErrorOutputs,
    retry?: Record<string, number>,
    document: object = drawn(runId, retry),
  ) => {
    await service.crash();
    if (kind === 'paths') return;
    const id = `${MOCK_USER_ID}:${runId}`;
    const { rows } = await dbos.query<{ inputs: string }>(
      `SELECT inputs FROM dbos.workflow_status WHERE workflow_uuid = $1`,
      [id],
    );
    const held = JSON.parse(rows[0]!.inputs) as {
      json: Array<{ plan: { id: string } }>;
      meta?: { values?: Record<string, unknown> };
    };
    const lanes = compileWorkflowIrDag(document as WorkflowIR, undefined, undefined, kind);
    held.json[0]!.plan = { ...lanes, id: held.json[0]!.plan.id };
    // It names the fields of the plan taken out that were undefined, a handler's among them.
    const undefinedFields = held.meta?.values ?? {};
    for (const field of Object.keys(undefinedFields)) {
      if (field.startsWith('0.plan.')) delete undefinedFields[field];
    }
    await dbos.query(`UPDATE dbos.workflow_status SET inputs = $2 WHERE workflow_uuid = $1`, [
      id,
      JSON.stringify(held),
    ]);
  };

  const count = (runId: string, ...steps: string[]) => steps.map((id) => fixture.count(`/${runId}/${id}`));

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

  /** Kills the run `kind` while its first step, the step behind the error output and the wait are at work, and answers the wait. */
  const handled = async (kind: ErrorOutputs) => {
    const at = (id: string): string => `/${kind}/${id}`;
    fixture.hold(at('ask'));
    await start(kind);
    await fixture.untilHit(at('ask'));

    await cutOff(kind, kind);
    fixture.fail(at('ask'));
    fixture.release(at('ask'));
    fixture.hold(at('other'));
    await boot();
    await fixture.untilHit(at('other'));
    expect(count(kind, 'ask', 'other')).toEqual([2, 1]);

    await service.crash();
    await boot();
    await fixture.untilHit(at('other'), 2);
    fixture.release(at('other'));
    await parked(kind);

    await service.crash();
    fixture.hold(at('send'));
    await boot();
    await post(`/api/runs/${kind}/events`, { topic: 'approval', payload: { by: ' ok' } });
  };

  it('repeats only the step it cut off, and goes on where the paths meet again', async () => {
    await handled('paths');
    await fixture.untilHit('/paths/send');
    await service.crash();
    await boot();
    await fixture.untilHit('/paths/send', 2);
    fixture.release('/paths/send');
    await ends('paths', 'completed');

    expect(count('paths', 'ask', 'only', 'other', 'send')).toEqual([2, 0, 2, 2]);
    expect(await stepsOf('paths')).toEqual({
      ask: 'error',
      other: 'completed',
      approve: 'completed',
      send: 'completed',
      say: 'completed',
    });
    const { outputs } = await run('paths');
    expect(outputs).toMatchObject({ say: '200 ok' });
    expect(await handedOn('paths')).toEqual([
      ['ask', { error: { message: expect.stringContaining('500') }, __errored: true }],
    ]);
  }, 240_000);

  it('ends with the steps of its own that an error output has in a run an earlier release started', async () => {
    await handled('lanes');
    await ends('lanes', 'completed');
    expect(count('lanes', 'ask', 'only', 'other', 'send')).toEqual([2, 0, 2, 0]);
    expect(await stepsOf('lanes')).toEqual({
      ask: 'error',
      'ask#error/other': 'completed',
      'ask#error/approve': 'completed',
    });
  }, 240_000);

  it('keeps the handlers an earlier release gave a run under way, and gives the next run each only where its own step fails', async () => {
    const call = (runId: string, id: string) =>
      irNode(id, 'http.send_request', { method: 'POST', body: {}, url: `${fixture.base}/${runId}/${id}` });
    // The loop behind the error output of "ask" is around "tell", a step of the flow with a handler of its own.
    const sharing = (runId: string) =>
      ir(
        [
          ...['ask', 'tell', 'sorry'].map((id) => call(runId, id)),
          irNode('each', 'orchestr:loop', { items: '[1]' }),
        ],
        [
          edgeOn('ask', 'tell'),
          edgeOn('ask', 'each', 0, 'error'),
          edgeOn('each', 'tell'),
          edgeOn('tell', 'sorry', 0, 'error'),
        ],
      );
    const failedAsk = async (runId: string, startedAs?: ErrorOutputs) => {
      const ask = `/${runId}/ask`;
      if (startedAs) fixture.hold(ask);
      else fixture.fail(ask);
      await post('/api/runs/async', { run_id: runId, workflow_ir: sharing(runId) });
      await fixture.untilHit(ask);
      if (startedAs) {
        await cutOff(runId, startedAs, undefined, sharing(runId));
        fixture.fail(ask);
        fixture.release(ask);
        await boot();
      }
      await ends(runId, 'completed');
      return { sent: count(runId, 'tell', 'sorry'), steps: await stepsOf(runId) };
    };

    expect(await failedAsk('underway', 'lanes')).toEqual({
      sent: [0, 1],
      steps: { ask: 'error', 'ask#error/sorry': 'completed' },
    });
    expect(await failedAsk('next')).toEqual({ sent: [0, 0], steps: { ask: 'error' } });
  }, 180_000);

  it('takes the error output only after the last try, also when the service ends before the run took note of it', async () => {
    const twice = { maxAttempts: 2, backoffMs: 2_000 };
    fixture.hold('/spent/ask');
    await start('spent', twice);
    await fixture.untilHit('/spent/ask');
    await cutOff('spent', 'paths', twice);
    fixture.fail('/spent/ask');
    fixture.release('/spent/ask');
    await boot();
    await fixture.untilHit('/spent/ask', 2);
    await dbos.query('BEGIN');
    // No step's end can be taken note of while this holds.
    await dbos.query('LOCK TABLE dbos.operation_outputs IN SHARE ROW EXCLUSIVE MODE');
    await fixture.untilHit('/spent/ask', 3);
    expect(count('spent', 'other')).toEqual([0]);
    await service.crash();
    await dbos.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`,
    );
    await dbos.query('ROLLBACK');

    await boot();
    await parked('spent');
    expect(count('spent', 'only', 'other')).toEqual([0, 1]);
    await post('/api/runs/spent/events', { topic: 'approval', payload: { by: ' ok' } });
    await ends('spent', 'completed');
    expect(count('spent', 'send')).toEqual([1]);
  }, 180_000);

  it('takes no error output of a run that was cancelled while the step was at work', async () => {
    fixture.hold('/stopped/ask');
    await start('stopped');
    await fixture.untilHit('/stopped/ask');
    await cutOff('stopped', 'paths');
    await boot();
    await fixture.untilHit('/stopped/ask', 2);
    await post('/api/runs/stopped/cancel', {});
    await ends('stopped', 'cancelled');
    fixture.fail('/stopped/ask');
    fixture.release('/stopped/ask');
    await service.crash();
    await boot();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(count('stopped', 'ask', 'only', 'other')).toEqual([2, 0, 0]);
    expect((await run('stopped')).status).toBe('cancelled');
  }, 180_000);

  it('ends the step a crash cut off in a called workflow that started over and went another way, and runs it as usual when that one starts over again', async () => {
    const all = ['done', 'failed', 'cancelled'];
    /** Deploys a workflow of `steps` that others can call, and answers the step that calls it. */
    const callOf = async (name: string, first: string, steps: unknown[], edges: unknown[]) => {
      const inputs = { tool_name: name, description: name, inputs: [] };
      const drawn = ir(
        [irNode('trigger', 'orchestr:tool_trigger', inputs), ...steps],
        [edgeOn('trigger', first), ...edges],
      );
      const res = await fetch(`${service.base}/api/deploy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workflow_json: { ...drawn, name } }),
      });
      const { workflow_id } = (await res.json()) as { workflow_id: string };
      return irNode('call', 'orchestr:call_workflow', { workflow_id });
    };
    /** Asks and sends, and when it can't ask sends nothing, tells and notes it; its caller goes on to `after`. */
    const begin = async (name: string) => {
      const at = (id: string) =>
        irNode(id, 'http.send_request', { method: 'POST', body: {}, url: `${fixture.base}/${name}/${id}` });
      const inner = await callOf(
        `${name} inner`,
        'ask',
        [at('ask'), at('send'), at('tell'), at('note')],
        [edgeOn('ask', 'send'), edgeOn('ask', 'tell', 0, 'error'), edgeOn('tell', 'note')],
      );
      const middle = await callOf(`${name} middle`, 'call', [inner, at('after')], [edgeOn('call', 'after')]);
      fixture.hold(`/${name}/send`);
      await post('/api/runs/async', { run_id: name, workflow_ir: ir([middle], []) });
      await fixture.untilHit(`/${name}/send`);
    };
    const inner = async (name: string) => {
      const { rows } = await db.query<{ id: string; status: string; failed_at: string | null }>(
        `SELECT r.id, r.status, ${failedNodeIdSql('r.id', '$2')} AS failed_at FROM runtime_runs r
          WHERE r.parent_run_id = (SELECT id FROM runtime_runs WHERE parent_run_id = $1)`,
        [`${MOCK_USER_ID}:${name}`, []],
      );
      return rows[0]!;
    };
    const send = async (name: string) => {
      const { rows } = await db.query(
        `SELECT status, error, continued, finished_at IS NOT NULL AS has_end FROM runtime_run_steps
          WHERE run_id = $1 AND step_key = 'send'`,
        [(await inner(name)).id],
      );
      return rows[0] as unknown;
    };
    const cutOffStep = {
      status: 'error',
      error: 'Cut off when the service restarted. The run then started over and ended without this step.',
      continued: true,
      has_end: false,
    };

    for (const name of all) await begin(name);
    await service.crash();
    for (const name of all) fixture.fail(`/${name}/ask`);
    fixture.fail('/failed/tell');
    fixture.hold('/cancelled/tell');
    fixture.hold('/done/after');
    await boot();

    await fixture.untilHit('/cancelled/tell');
    expect(await send('cancelled')).toMatchObject({ status: 'running', has_end: false });
    await post('/api/runs/cancelled/cancel', {});
    fixture.release('/cancelled/tell');
    await fixture.untilHit('/done/after');
    await ends('failed', 'error');
    await until(
      async () => ((await send('cancelled')) as { status: string }).status !== 'running',
      'the cancelled run unwound',
    );
    for (const name of all) expect({ name, send: await send(name) }).toEqual({ name, send: cutOffStep });
    const read = await fetch(`${service.base}/api/runs/${encodeURIComponent((await inner('done')).id)}`);
    const { steps } = (await read.json()) as { steps: { step_key: string }[] };
    const told = (key: string) => steps.find(({ step_key }) => step_key === key);
    expect(told('send')).toMatchObject({ continued: true, cut_off: true, cancelled: false });
    expect(told('ask')).toMatchObject({ continued: true, cut_off: false, cancelled: false });
    expect(await inner('done')).toMatchObject({ status: 'completed', failed_at: null });
    expect(await inner('failed')).toMatchObject({ status: 'error', failed_at: 'tell' });
    expect(await inner('cancelled')).toMatchObject({ status: 'cancelled' });

    await service.crash();
    fixture.mend('/done/ask');
    await boot();
    await fixture.untilHit('/done/send', 2);
    expect(await send('done')).toEqual({ status: 'running', error: null, continued: false, has_end: false });
    fixture.release('/done/send');
    await fixture.untilHit('/done/after', 2);
    expect(await send('done')).toEqual({ status: 'completed', error: null, continued: false, has_end: true });
    fixture.release('/done/after');
    await ends('done', 'completed');
  }, 240_000);
});

import { Client } from 'pg';

import { ir, irNode } from './support/golden-docs';
import { callStep, chain, edgeOn, HitFixture, MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase, withDatabase } from './support/test-db';

const GIVEN_UP =
  'The service stopped unexpectedly 3 times while this step was running, so it was not tried again. Another step may have been the cause.';

interface StepRow {
  step_key: string;
  status: string;
  error: string | null;
  strikes: number;
}

/** The service, a process of its own with DBOS on, ended from outside while its steps run, as a step that takes it down ends it. */
describe('a step running each time the service goes down (e2e, DBOS on)', () => {
  const fixture = new HitFixture();
  let databaseUrl = '';
  let db: Client;
  let dbos: Client;
  let service: ServiceProcess;

  const boot = async (model?: 'tool-every-turn') => {
    service = await bootService({ service: THIS_SERVICE, databaseUrl, ...(model ? { model } : {}) });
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

  const start = (runId: string, nodes: unknown[], edges: unknown[]) =>
    post('/api/runs/async', { run_id: runId, workflow_ir: ir(nodes, edges) });

  const approve = (runId: string) =>
    post(`/api/runs/${runId}/events`, { topic: 'ok', payload: { approved: true } });

  const statusOf = async (runId: string) =>
    (
      await db.query<{ status: string }>(`SELECT status FROM runtime_runs WHERE id = $1`, [
        `${MOCK_USER_ID}:${runId}`,
      ])
    ).rows[0]?.status;

  const becomes = (runId: string, status: string) =>
    until(async () => (await statusOf(runId)) === status, `${runId} ${status}`);

  /** The run's steps, those of the runs it called included, by their key. */
  const stepsOf = async (runId: string): Promise<Record<string, Omit<StepRow, 'step_key'>>> => {
    const { rows } = await db.query<StepRow>(
      `SELECT s.step_key, s.status, s.error, s.strikes FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id
        WHERE r.id = $1 OR r.parent_run_id = $1`,
      [`${MOCK_USER_ID}:${runId}`],
    );
    return Object.fromEntries(rows.map(({ step_key, ...step }) => [step_key, step]));
  };

  const approval = irNode('ok', 'orchestr:wait_for_event', { topic: 'ok', timeout_ms: 3_600_000 });

  /** Deploys a workflow of `steps`, one after the other, and answers the step that calls it. */
  const callable = async (name: string, steps: Array<ReturnType<typeof irNode>>) => {
    const trigger = irNode('trigger', 'orchestr:tool_trigger', {
      tool_name: name,
      description: name,
      inputs: [],
    });
    const drawn = ir([trigger, ...steps], chain(['trigger', ...steps.map(({ id }) => id)]));
    const { workflow_id } = await post('/api/deploy', { workflow_json: { ...drawn, name } });
    return irNode('call', 'orchestr:call_workflow', { workflow_id });
  };

  const parked = (runId: string) => becomes(runId, 'waiting');

  beforeAll(async () => {
    await fixture.listen();
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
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

  it('is not run a fourth time, in a branch, in a loop’s third round or in a called workflow, and everything beside it goes on', async () => {
    const works = await callable('works', [callStep(fixture.base, 'first'), callStep(fixture.base, 'inner')]);
    const rests = await callable('rests', [
      irNode('nap', 'orchestr:wait_for_duration', { amount: 30, unit: 'minutes' }),
    ]);
    const bad = callStep(fixture.base, 'bad');
    ['/bad', '/round-2', '/inner'].forEach((path) => fixture.hold(path));
    await start(
      'beside',
      [
        callStep(fixture.base, 'start'),
        { ...bad, parameters: { ...bad.parameters, onError: 'continue' } },
        callStep(fixture.base, 'after-bad'),
        approval,
        callStep(fixture.base, 'after-ok'),
      ],
      [...chain(['start', 'bad', 'after-bad']), ...chain(['start', 'ok', 'after-ok'])],
    );
    await start(
      'loops',
      [
        irNode('loop', 'orchestr:loop', {
          mode: 'while',
          condition: { left: '{{loopRound}}', op: 'lt', right: 5 },
          max_iterations: 5,
        }),
        irNode('asks', 'http.send_request', { method: 'GET', url: `${fixture.base}/round-{{loopRound}}` }),
      ],
      chain(['loop', 'asks']),
    );
    await start('calls', [works], []);
    await start('rests', [rests], []);
    await parked('beside');

    for (let down = 1; down <= 3; down++) {
      await Promise.all(['/bad', '/round-2', '/inner'].map((path) => fixture.untilHit(path, down)));
      await service.crash();
      await boot();
    }
    await becomes('loops', 'error');
    await becomes('calls', 'error');
    await until(() => Promise.resolve(fixture.count('/after-bad') === 1), 'the step after the one given up');

    const [beside, loops, calls, naps] = await Promise.all(
      ['beside', 'loops', 'calls', 'rests'].map(stepsOf),
    );
    expect(beside).toMatchObject({
      start: { status: 'completed', strikes: 0 },
      bad: { status: 'error', error: GIVEN_UP, strikes: 3 },
      ok: { status: 'running', strikes: 0 },
    });
    expect(loops).toMatchObject({
      'loop#0/asks': { status: 'completed', strikes: 0 },
      'loop#1/asks': { status: 'completed', strikes: 0 },
      'loop#2/asks': { status: 'error', error: GIVEN_UP, strikes: 3 },
    });
    expect(calls).toMatchObject({
      call: { status: 'error', strikes: 0 },
      first: { status: 'completed', strikes: 0 },
      inner: { status: 'error', error: GIVEN_UP, strikes: 3 },
    });
    expect(naps).toMatchObject({
      call: { status: 'running', strikes: 0 },
      nap: { status: 'running', strikes: 0 },
    });
    expect(['/bad', '/round-2', '/inner', '/start'].map((path) => fixture.count(path))).toEqual([3, 3, 3, 1]);
    expect(service.log()).toMatch(
      /ended without being told to 3 times or more while these step\(s\) were running[^"]*: (?=[^"]*bad of run)(?=[^"]*loop#2\/asks of run)(?=[^"]*inner of run)/,
    );

    await approve('beside');
    await becomes('beside', 'completed');
    expect(fixture.count('/after-ok')).toBe(1);
  }, 240_000);

  it('gets no strike from a stop, even one that is killed as it stops, and one from a crash', async () => {
    fixture.hold('/long');
    await start('long', [callStep(fixture.base, 'long')], []);
    for (let stop = 1; stop <= 2; stop++) {
      await fixture.untilHit('/long', stop);
      process.kill(service.pid, 'SIGTERM');
      await service.logged('Shutting down: waiting up to');
      await service.crash();
      await boot();
    }
    await fixture.untilHit('/long', 3);
    expect(await stepsOf('long')).toMatchObject({ long: { status: 'running', strikes: 0 } });
    // As when the service ends between a wait's beginning and its being recorded as waiting.
    await start('begun', [approval], []);
    await parked('begun');
    await db.query(`UPDATE runtime_run_steps SET waiting_topic = NULL WHERE run_id = $1`, [
      `${MOCK_USER_ID}:begun`,
    ]);

    await service.crash();
    await boot();
    await fixture.untilHit('/long', 4);
    expect(await stepsOf('long')).toMatchObject({ long: { status: 'running', strikes: 1 } });
    expect(await stepsOf('begun')).toMatchObject({ ok: { status: 'running', strikes: 0 } });
    fixture.release('/long');
    await becomes('long', 'completed');
  }, 240_000);

  it('goes on after any number of starts while it waits, and so does a run an earlier version gave up for them, but never one whose row has ended', async () => {
    const waits = [approval, callStep(fixture.base, 'approved')];
    for (const runId of ['often', 'given-up', 'ended']) {
      await start(runId, waits, chain(['ok', 'approved']));
      await parked(runId);
    }
    await service.terminate();
    const set = (runId: string, status: string) =>
      dbos.query(
        `UPDATE dbos.workflow_status SET recovery_attempts = 150, status = $2 WHERE workflow_uuid = $1`,
        [`${MOCK_USER_ID}:${runId}`, status],
      );
    await set('often', 'PENDING');
    await set('given-up', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED');
    await set('ended', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED');
    await db.query(
      `UPDATE runtime_runs SET status = 'cancelled', finished_at = now() WHERE run_id = 'ended'`,
    );
    await boot();

    for (const runId of ['often', 'given-up']) {
      await approve(runId);
      await becomes(runId, 'completed');
    }
    expect(fixture.count('/approved')).toBe(2);
    expect(await statusOf('ended')).toBe('cancelled');
    const left = await dbos.query<{ status: string }>(
      `SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`,
      [`${MOCK_USER_ID}:ended`],
    );
    expect(left.rows).toEqual([{ status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' }]);
  }, 120_000);

  it('counts an AI Agent’s anew once a turn or tool call of it has ended, and gives the agent up after three in one', async () => {
    await service.terminate();
    await boot('tool-every-turn');
    fixture.hold('/tool');
    const agent = irNode('agent', 'orchestr:agent', {
      model: { provider: 'claude', model: 'claude-opus-4-8' },
      system_prompt: 'Look it up.',
      max_steps: 9,
      input: 'go',
    });
    await start('agent', [agent, callStep(fixture.base, 'tool')], [edgeOn('agent', 'tool', 0, 'tool')]);
    for (let down = 1; down <= 2; down++) {
      await fixture.untilHit('/tool', down);
      await service.crash();
      await boot('tool-every-turn');
    }
    await fixture.untilHit('/tool', 3);
    expect(await stepsOf('agent')).toMatchObject({ agent: { strikes: 2 } });
    fixture.release('/tool');
    fixture.hold('/tool');
    for (let down = 4; down <= 6; down++) {
      await fixture.untilHit('/tool', down);
      await service.crash();
      await boot('tool-every-turn');
    }
    await becomes('agent', 'error');

    expect(await stepsOf('agent')).toMatchObject({
      agent: { status: 'error', error: GIVEN_UP, strikes: 3 },
    });
    expect(fixture.count('/tool')).toBe(6);

    // A workflow it calls: the step inside is given up, not the agent, which is told and may call again.
    fixture.hold('/asked');
    const asks = await callable('asks', [callStep(fixture.base, 'asked')]);
    await start('agent-calls', [agent, asks], [edgeOn('agent', 'call', 0, 'tool')]);
    for (let down = 1; down <= 3; down++) {
      await fixture.untilHit('/asked', down);
      await service.crash();
      await boot('tool-every-turn');
    }
    await fixture.untilHit('/asked', 4);
    expect(await stepsOf('agent-calls')).toMatchObject({ agent: { status: 'running', strikes: 0 } });
    const inside = await db.query<StepRow>(
      `SELECT status, error, strikes FROM runtime_run_steps WHERE step_key = 'asked' ORDER BY started_at`,
    );
    expect(inside.rows).toEqual([
      { status: 'error', error: GIVEN_UP, strikes: 3 },
      { status: 'running', error: null, strikes: 0 },
    ]);
  }, 240_000);
});

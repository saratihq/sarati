import { createServer, type AddressInfo } from 'node:net';

import { Client } from 'pg';

import { ir, irNode } from './support/golden-docs';
import { callStep, chain, edgeOn, HitFixture, MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, startService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase, withDatabase } from './support/test-db';

const GIVEN_UP =
  'The service stopped unexpectedly 3 times while this step was running, so it was not tried again. Another step may have been the cause.';
const GIVEN_UP_AGAIN =
  'The service stopped unexpectedly while this step was running, as it had in an earlier round, so it was not tried again. Another step may have been the cause.';
const NOT_STARTED =
  'The service stopped unexpectedly while this step was running in 3 earlier rounds, so it is not started again in this run. Another step may have been the cause.';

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
    await until(async () => (await stepsOf('rests')).nap !== undefined, 'the called run asleep');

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

  it('gets no strike from a stop that something else holds up', async () => {
    fixture.hold('/held-up');
    const leaver = '00000000-0000-4000-8000-0000000000de';
    await db.query(
      `INSERT INTO users (id, email, name, deleted_at) VALUES ($1, 'leaver@example.com', 'Leaver', now())`,
      [leaver],
    );
    await db.query('BEGIN');
    // Each start goes on with an account's deletion, and a stop waits up to 8 s for that before it comes to DBOS.
    await db.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [leaver]);
    try {
      await service.crash();
      await boot();
      await start('held-up', [callStep(fixture.base, 'held-up')], []);
      await fixture.untilHit('/held-up', 1);
      const waiting = async () =>
        (
          await db.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          )
        ).rows.length > 0;
      await until(waiting, 'the deletion held up');
      process.kill(service.pid, 'SIGTERM');
      const marked = async () =>
        (await db.query<{ marked: boolean }>(`SELECT told_to_stop = starts AS marked FROM instance_state`))
          .rows[0]!.marked;
      await until(marked, 'the start told to stop', 160);
      await service.crash();
    } finally {
      await db.query('ROLLBACK');
      await db.query(`DELETE FROM users WHERE id = $1`, [leaver]);
    }
    await boot();
    await fixture.untilHit('/held-up', 2);
    expect(await stepsOf('held-up')).toMatchObject({ 'held-up': { status: 'running', strikes: 0 } });
    fixture.release('/held-up');
    await becomes('held-up', 'completed');
  }, 240_000);

  it('gets no strike from starts that fail on their own, though they ran it', async () => {
    fixture.hold('/port');
    await start('port', [callStep(fixture.base, 'port')], []);
    await fixture.untilHit('/port', 1);
    await service.terminate();
    const inUse = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => inUse.listen(0, '127.0.0.1', resolve));
    const { port } = inUse.address() as AddressInfo;
    const ranIt = async () =>
      (
        await db.query<{ ran: boolean }>(
          `SELECT s.begun_in = i.starts AS ran FROM runtime_run_steps s, instance_state i WHERE s.step_key = 'port'`,
        )
      ).rows[0]!.ran;
    try {
      // One can end before it gets to the step.
      for (let ran = 0, failed = 0; ran < 3; ran += Number(await ranIt()), failed++) {
        expect(failed).toBeLessThan(12);
        const failing = startService({ service: THIS_SERVICE, databaseUrl, port });
        await expect(failing.answered).rejects.toThrow('the service exited as it booted');
        expect(failing.log()).toContain('EADDRINUSE');
      }
    } finally {
      await new Promise((resolve) => inUse.close(resolve));
    }
    const tried = fixture.count('/port');
    await boot();
    await fixture.untilHit('/port', tried + 1);
    expect(await stepsOf('port')).toMatchObject({ port: { status: 'running', strikes: 0 } });
    fixture.release('/port');
    await becomes('port', 'completed');
  }, 240_000);

  it('gets no strike while a lock is held on the steps, which keeps no start waiting', async () => {
    fixture.hold('/locked');
    await start('locked', [callStep(fixture.base, 'locked')], []);
    await fixture.untilHit('/locked', 1);
    const number = async () =>
      Number((await db.query<{ starts: string }>(`SELECT starts FROM instance_state`)).rows[0]!.starts);
    const before = await number();
    await service.crash();
    await db.query('BEGIN');
    // As a CREATE INDEX holds.
    await db.query('LOCK TABLE runtime_run_steps IN SHARE MODE');
    try {
      const since = Date.now();
      await boot();
      expect(Date.now() - since).toBeLessThan(20_000);
      await service.logged(
        /Couldn't count the steps that were running when the service ended: [^"]*lock timeout/,
      );
      expect(await number()).toBe(before + 1);
    } finally {
      await db.query('ROLLBACK');
    }
    await fixture.untilHit('/locked', 2);
    expect(await stepsOf('locked')).toMatchObject({ locked: { status: 'running', strikes: 0 } });
    await service.crash();
    await boot();
    await fixture.untilHit('/locked', 3);
    expect(await stepsOf('locked')).toMatchObject({ locked: { status: 'running', strikes: 1 } });
    fixture.release('/locked');
    await becomes('locked', 'completed');
  }, 240_000);

  it('is given up at its first strike once an earlier round of it was, and not started once three were, in a loop, in the calls of a workflow and in a loop inside one', async () => {
    const loop = (rounds: number) =>
      irNode('loop', 'orchestr:loop', {
        mode: 'while',
        condition: { left: '{{loopRound}}', op: 'lt', right: rounds - 1 },
        max_iterations: rounds,
      });
    const goesOn = (step: ReturnType<typeof irNode>) => ({
      ...step,
      parameters: { ...step.parameters, onError: 'continue' },
    });
    const asks = (path: string) =>
      goesOn(irNode('asks', 'http.send_request', { method: 'GET', url: `${fixture.base}/${path}` }));
    const rounds = [0, 1, 2, 3, 4, 5];
    // The first round of the loop inside the called workflow is a good one, which each start runs again.
    for (const round of rounds) fixture.hold(`/plain-${round}`);
    for (const round of rounds.slice(1)) fixture.hold(`/within-${round}`);
    ['/called', '/last'].forEach((path) => fixture.hold(path));

    const inside = irNode('trigger', 'orchestr:tool_trigger', {
      ...{ tool_name: 'within', description: 'within', inputs: [] },
    });
    const within = ir(
      [inside, loop(6), asks('within-{{loopRound}}'), callStep(fixture.base, 'last')],
      [...chain(['trigger', 'loop', 'asks']), edgeOn('loop', 'last', 1)],
    );
    const { workflow_id } = await post('/api/deploy', { workflow_json: { ...within, name: 'within' } });
    await start('within', [irNode('call', 'orchestr:call_workflow', { workflow_id })], []);
    const called = goesOn(await callable('one-step', [callStep(fixture.base, 'called')]));
    await start('calls-each-round', [loop(6), called], chain(['loop', 'call']));
    await start('plain', [loop(6), asks('plain-{{loopRound}}')], chain(['loop', 'asks']));

    // Three crashes in the first round that is guilty, then one in each of the next two.
    const guilty = [0, 0, 0, 1, 2];
    for (const [down, round] of guilty.entries()) {
      const nth = round === 0 ? down + 1 : 1;
      await fixture.untilHit(`/plain-${round}`, nth);
      await fixture.untilHit(`/within-${round + 1}`, nth);
      await fixture.untilHit('/called', down + 1);
      await service.crash();
      await boot();
    }
    await becomes('plain', 'completed');
    await becomes('calls-each-round', 'completed');
    await fixture.untilHit('/last', 1);

    const sent = (path: string) => rounds.map((round) => fixture.count(`/${path}-${round}`));
    expect(sent('plain')).toEqual([3, 1, 1, 0, 0, 0]);
    expect(sent('within')).toEqual([6, 3, 1, 1, 0, 0]);
    expect(fixture.count('/called')).toBe(5);
    const plain = await stepsOf('plain');
    expect(rounds.map((round) => plain[`loop#${round}/asks`]!.error)).toEqual([
      ...[GIVEN_UP, GIVEN_UP_AGAIN, GIVEN_UP_AGAIN],
      ...[NOT_STARTED, NOT_STARTED, NOT_STARTED],
    ]);
    const insideOnes = async () => {
      const steps = await stepsOf('within');
      return rounds.map((round) => steps[`loop#${round}/asks`]!.error);
    };
    const ended = [null, GIVEN_UP, GIVEN_UP_AGAIN, GIVEN_UP_AGAIN, NOT_STARTED, NOT_STARTED];
    expect(await insideOnes()).toEqual(ended);

    // The called workflow starts over at the next start, and its rounds end as they had.
    await service.terminate();
    await boot();
    await fixture.untilHit('/last', 2);
    expect(await insideOnes()).toEqual(ended);
    expect(sent('within')).toEqual([7, 3, 1, 1, 0, 0]);
    fixture.release('/last');
    await becomes('within', 'completed');

    // Another run counts anew.
    for (const round of rounds) fixture.release(`/plain-${round}`);
    await start('plain-again', [loop(6), asks('plain-{{loopRound}}')], chain(['loop', 'asks']));
    await becomes('plain-again', 'completed');
    expect(sent('plain')).toEqual([4, 2, 2, 1, 1, 1]);
  }, 300_000);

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
    // As when it waits for its model's next try: the start after that begins its turn anew, and it waits no more.
    await fixture.untilHit('/tool', 1);
    await db.query(`UPDATE runtime_run_steps SET next_try_at = now() + interval '1 hour' WHERE run_id = $1`, [
      `${MOCK_USER_ID}:agent`,
    ]);
    await service.crash();
    await boot('tool-every-turn');
    await fixture.untilHit('/tool', 2);
    expect(await stepsOf('agent')).toMatchObject({ agent: { strikes: 0 } });
    for (let down = 2; down <= 3; down++) {
      await fixture.untilHit('/tool', down);
      await service.crash();
      await boot('tool-every-turn');
    }
    await fixture.untilHit('/tool', 4);
    expect(await stepsOf('agent')).toMatchObject({ agent: { strikes: 2 } });
    fixture.release('/tool');
    fixture.hold('/tool');
    for (let down = 5; down <= 7; down++) {
      await fixture.untilHit('/tool', down);
      await service.crash();
      await boot('tool-every-turn');
    }
    await becomes('agent', 'error');

    expect(await stepsOf('agent')).toMatchObject({
      agent: { status: 'error', error: GIVEN_UP, strikes: 3 },
    });
    expect(fixture.count('/tool')).toBe(7);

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

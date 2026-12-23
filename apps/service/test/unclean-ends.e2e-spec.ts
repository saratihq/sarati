import { createServer, type AddressInfo } from 'node:net';

import { Logger } from '@nestjs/common';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { newId } from '../src/database/ids';
import { UncleanEnds } from '../src/runtime/unclean-ends';
import { ir, irNode } from './support/golden-docs';
import { callStep, chain, edgeOn, HitFixture, MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, startService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase, withDatabase } from './support/test-db';

const GIVEN_UP =
  'The service stopped unexpectedly 3 times while this step was running, so it was not tried again. Another step may have been the cause.';
const GIVEN_UP_AGAIN =
  'The service stopped unexpectedly while this step was running, as it had in an earlier round, so it was not tried again. Another step may have been the cause.';
const NOT_STARTED =
  'The service stopped unexpectedly at least 3 times in a row while this step was running, so it is not started again in this run. Another step may have been the cause.';
const NOT_STARTED_AFTER_TEN =
  'The service stopped unexpectedly at least 10 times while this step was running, so it is not started again in this run. Another step may have been the cause.';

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

  const loop = (rounds: number) =>
    irNode('loop', 'orchestr:loop', {
      mode: 'while',
      condition: { left: '{{loopRound}}', op: 'lt', right: rounds - 1 },
      max_iterations: rounds,
    });

  /** Four calls at once of a workflow whose one step asks at `/<name>-<round>`, for each round of a loop. */
  const fourAtOnce = async (name: string) => {
    const trigger = irNode('trigger', 'orchestr:tool_trigger', {
      ...{ tool_name: name, description: name },
      inputs: [{ name: 'round', type: 'string', description: 'which round', required: true }],
    });
    const step = irNode('each', 'http.send_request', {
      ...{ method: 'GET', url: `${fixture.base}/${name}-{{trigger.round}}` },
    });
    const drawn = ir([trigger, step], chain(['trigger', 'each']));
    const { workflow_id } = await post('/api/deploy', { workflow_json: { ...drawn, name } });
    const calls = [1, 2, 3, 4].map((n) =>
      goesOn(
        irNode(`call${n}`, 'orchestr:call_workflow', { workflow_id, input: { round: '{{loopRound}}' } }),
      ),
    );
    return { calls, edges: calls.map(({ id }) => edgeOn('loop', id)) };
  };

  /** How often each error, or none, ended the steps of the runs `runId` called. */
  const endedInCalls = async (runId: string): Promise<Record<string, number>> => {
    const { rows } = await db.query<{ error: string | null; steps: number }>(
      `SELECT s.error, count(*)::int AS steps FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id
        WHERE r.parent_run_id = $1 AND s.finished_at IS NOT NULL GROUP BY s.error`,
      [`${MOCK_USER_ID}:${runId}`],
    );
    return Object.fromEntries(rows.map(({ error, steps }) => [String(error), steps]));
  };

  const goesOn = (step: ReturnType<typeof irNode>) => ({
    ...step,
    parameters: { ...step.parameters, onError: 'continue' },
  });

  const asks = (path: string) =>
    goesOn(irNode('asks', 'http.send_request', { method: 'GET', url: `${fixture.base}/${path}` }));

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
    const asleep = async () =>
      (
        await db.query(
          `SELECT 1 FROM runtime_run_steps s JOIN instance_state i ON s.begun_in = i.starts WHERE s.step_key = 'nap'`,
        )
      ).rows.length > 0;
    await until(asleep, 'the called run asleep');

    for (let down = 1; down <= 3; down++) {
      await Promise.all(['/bad', '/round-2', '/inner'].map((path) => fixture.untilHit(path, down)));
      // The step that calls begins again a moment before the one asleep, and the second crash comes in between.
      await until(asleep, 'the called run asleep again');
      if (down === 2)
        await db.query(`UPDATE runtime_run_steps SET begun_in = begun_in - 1 WHERE step_key = 'nap'`);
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

  it('is given up at its first strike once an earlier round of it was, and not started once three in a row were, in a loop, in the calls of a workflow, four at once too, and in a loop inside one', async () => {
    const rounds = [0, 1, 2, 3, 4, 5];
    // The first round of the loop inside the called workflow is a good one, which each start runs again.
    for (const round of rounds) fixture.hold(`/plain-${round}`);
    for (const round of rounds.slice(1)) fixture.hold(`/within-${round}`);
    for (const round of rounds) fixture.hold(`/all-four-${round}`);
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
    const four = await fourAtOnce('all-four');
    await start('all-four', [loop(6), ...four.calls], four.edges);
    await start('plain', [loop(6), asks('plain-{{loopRound}}')], chain(['loop', 'asks']));

    // Three crashes in the first round that is guilty, then one in each of the next two.
    const guilty = [0, 0, 0, 1, 2];
    for (const [down, round] of guilty.entries()) {
      const nth = round === 0 ? down + 1 : 1;
      await fixture.untilHit(`/plain-${round}`, nth);
      await fixture.untilHit(`/within-${round + 1}`, nth);
      await fixture.untilHit('/called', down + 1);
      await fixture.untilHit(`/all-four-${round}`, 4 * nth);
      await service.crash();
      await boot();
    }
    await becomes('plain', 'completed');
    await becomes('calls-each-round', 'completed');
    await becomes('all-four', 'completed');
    await fixture.untilHit('/last', 1);

    const sent = (path: string) => rounds.map((round) => fixture.count(`/${path}-${round}`));
    expect(sent('plain')).toEqual([3, 1, 1, 0, 0, 0]);
    expect(sent('within')).toEqual([6, 3, 1, 1, 0, 0]);
    expect(sent('all-four')).toEqual([12, 4, 4, 0, 0, 0]);
    expect(await endedInCalls('all-four')).toEqual({
      [GIVEN_UP]: 4,
      [GIVEN_UP_AGAIN]: 8,
      [NOT_STARTED]: 12,
    });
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

  it('is started in later rounds while others of it end by themselves, so a loop beside a guilty one loses only the rounds at work then, however many at once, and no more once it lost some ten times', async () => {
    // The round of each loop at work at each crash: guilty in every one, beside that one, and guilty in every fourth.
    const atWork = {
      guilty: [0, 0, 0, 1, 2],
      blameless: [5, 5, 5, 10, 15],
      fourth: [3, 3, 3, 7, 11, 15, 19, 23, 27, 31, 35, 39],
    };
    // Four calls at once in each of its rounds.
    const four = await fourAtOnce('four');
    const fourAtWork = [1, 1, 1, 6, 11];
    for (const round of fourAtWork) fixture.hold(`/four-${round}`);
    await start('four', [loop(20), ...four.calls], four.edges);
    const loops = Object.entries(atWork);
    for (const [name, rounds] of [...loops, ['fourth', [43]] as const]) {
      for (const round of rounds) fixture.hold(`/${name}-${round}`);
      if (rounds.length > 1)
        await start(name, [loop(60), asks(`${name}-{{loopRound}}`)], chain(['loop', 'asks']));
    }
    for (const down of atWork.fourth.keys()) {
      for (const [name, rounds] of loops) {
        const round = rounds[down];
        if (round === undefined) await becomes(name, 'completed');
        else await fixture.untilHit(`/${name}-${round}`, down < 3 ? down + 1 : 1);
      }
      const fourth = fourAtWork[down];
      if (fourth === undefined) await becomes('four', 'completed');
      else await fixture.untilHit(`/four-${fourth}`, 4 * (down < 3 ? down + 1 : 1));
      await service.crash();
      await boot();
    }
    await becomes('fourth', 'completed');

    const ended = async (name: string) => {
      const steps = await stepsOf(name);
      return Array.from({ length: 60 }, (_, round) => steps[`loop#${round}/asks`]!.error);
    };
    const expected = (rounds: number[], from: number, text: string | null) =>
      Array.from({ length: 60 }, (_, round) => {
        if (round >= from) return text;
        if (round === rounds[0]) return GIVEN_UP;
        return rounds.includes(round) ? GIVEN_UP_AGAIN : null;
      });
    expect(await ended('guilty')).toEqual(expected(atWork.guilty, 3, NOT_STARTED));
    expect(await ended('blameless')).toEqual(expected(atWork.blameless, 60, null));
    expect(await ended('fourth')).toEqual(expected(atWork.fourth, 40, NOT_STARTED_AFTER_TEN));
    expect(loops.map(([name]) => fixture.countUnder(`/${name}-`))).toEqual([5, 62, 42]);
    expect(await endedInCalls('four')).toEqual({ null: 68, [GIVEN_UP]: 4, [GIVEN_UP_AGAIN]: 8 });
    expect(fixture.countUnder('/four-')).toBe(88);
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

/** Which rounds count as given up in a row is read from the steps' rows, on Postgres. */
describe('the rounds of a step given up (e2e)', () => {
  let database: DataSource;
  let user = '';
  let ends: UncleanEnds;

  type Round = 'given up' | 'ended' | 'at work' | 'not started';
  const runs: Record<string, Array<[Round, number, number?, string?, number?]>> = {
    // What became of each round, when it began, when it ended, which step it is of, and the start it was cut off in if not its own.
    three: [
      ['ended', 0, 1],
      ['given up', 2, 3],
      ['given up', 4, 5],
      ['given up', 6, 7],
    ],
    between: [
      ['given up', 0, 1],
      ['given up', 2, 3],
      ['ended', 4, 5],
      ['given up', 6, 7],
    ],
    after: [
      ['given up', 0, 1],
      ['given up', 2, 3],
      ['given up', 4, 5],
      ['ended', 6, 7],
    ],
    beside: [
      ['given up', 0, 9],
      ['given up', 1, 9],
      ['given up', 6, 9],
      ['ended', 2, 7],
    ],
    'another step': [
      ['given up', 0, 1],
      ['given up', 2, 3],
      ['ended', 4, 5, 'other'],
      ['given up', 6, 7],
    ],
    'not started': [
      ['given up', 0, 1],
      ['given up', 2, 3],
      ['given up', 4, 5],
      ['not started', 6, 7],
    ],
    'ends well': [
      ['given up', 0, 1],
      ['given up', 2, 3],
      ['given up', 4, 5],
      ['at work', 5],
    ],
    'ends too': [
      ['given up', 0, 1],
      ['given up', 2, 3],
      ['given up', 4, 5],
      ['at work', 5],
    ],
    nine: Array.from({ length: 18 }, (_, i) => [i % 2 ? 'ended' : 'given up', i, i + 0.5]),
    'nine, and more not started': [
      ...Array.from({ length: 18 }, (_, i): [Round, number, number] => [
        i % 2 ? 'ended' : 'given up',
        i,
        i + 0.5,
      ]),
      ['not started', 18, 18.1],
      ['not started', 18.2, 18.3],
      ['not started', 18.4, 18.5],
    ],
    ten: Array.from({ length: 20 }, (_, i) => [i % 2 ? 'ended' : 'given up', i, i + 0.5]),
    'four at once, twice': Array.from({ length: 8 }, (_, i) => ['given up', i, 9, 'asks', i < 4 ? 1 : 2]),
    'four at once, three times': Array.from({ length: 12 }, (_, i) => [
      ...(['given up', i, 13, 'asks', Math.floor(i / 4)] as const),
    ]),
    'four at once, twice since one ended': [
      ['given up', 0, 1],
      ['ended', 2, 3],
      ...Array.from({ length: 8 }, (_, i): (typeof runs)[string][number] => [
        ...(['given up', 4 + i, 13, 'asks', i < 4 ? 4 : 5] as const),
      ]),
    ],
    'four at once, nine times': Array.from({ length: 45 }, (_, i) =>
      i % 5 === 4 ? ['ended', i, i + 0.5] : ['given up', i, i + 0.5, 'asks', Math.floor(i / 5)],
    ),
  };
  const insertRun = (id: string, parent: string | null = null, workflow: string | null = null) =>
    database.query(
      `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, parent_run_id, workflow_id)
       VALUES ($1, $1, $2, 'p', 'running', $3, $4) ON CONFLICT DO NOTHING`,
      [id, user, parent, workflow],
    );
  const insertRounds = async (run: string, rounds: (typeof runs)[string], first = 0) => {
    for (const [i, [became, began, ended, step = 'asks', start = Math.floor(began)]] of rounds.entries()) {
      const givenUp = became === 'given up';
      await database.query(
        `INSERT INTO runtime_run_steps (id, run_id, step_key, node_id, kind, status, strikes, given_up, begun_in, started_at, finished_at)
         VALUES ($1, $2, $3, $4, 'action', $5, $6, $7, $8, now() + $9 * interval '1 second', now() + $10 * interval '1 second')
         ON CONFLICT DO NOTHING`,
        [
          ...[newId(), run, `loop#${first + i}/${step}`, step, became === 'at work' ? 'running' : 'error'],
          ...[givenUp ? 1 : 0, givenUp || became === 'not started', start, began, ended],
        ],
      );
    }
  };

  /** What the next round of the step is told, which has its row by then as any that begins. */
  const refusal = async (run: string, workflow: string | null = null, runId = run) => {
    if (runId !== run) await insertRun(runId, run, workflow);
    await insertRounds(runId, [['at work', 20]], 99);
    return ends.refusal({ runId, stepKey: 'loop#99/asks', root: run, workflow });
  };

  beforeAll(async () => {
    database = await new DataSource({
      type: 'postgres',
      url: await createE2eDatabase(ADMIN_URL),
    }).initialize();
    user = newId();
    await database.query(`INSERT INTO users (id, email, name) VALUES ($1, 'rounds@example.com', 'Rounds')`, [
      user,
    ]);
    for (const [run, rounds] of Object.entries(runs)) {
      await insertRun(run);
      await insertRounds(run, rounds);
    }
    ends = new UncleanEnds(database);
    await ends.begin(5_000);
  }, 120_000);

  afterAll(() => database.destroy());

  it('count while none of it has ended by itself since the last began, whatever became of the others', async () => {
    const answers = async (names: string[]) => Promise.all(names.map((name) => refusal(name)));
    const stopped = ['three', 'another step', 'not started', 'four at once, three times'];
    expect(await answers(stopped)).toEqual(stopped.map(() => NOT_STARTED));
    const goOn = ['between', 'after', 'beside', 'nine', 'nine, and more not started'];
    const atOnce = ['four at once, twice', 'four at once, twice since one ended', 'four at once, nine times'];
    expect(await answers([...goOn, ...atOnce])).toEqual([...goOn, ...atOnce].map(() => null));
    expect(await refusal('ten')).toBe(NOT_STARTED_AFTER_TEN);
  });

  it('count until one still at work ends by itself, and on if that is given up too', async () => {
    expect(await refusal('ends well')).toBe(NOT_STARTED);
    expect(await refusal('ends too')).toBe(NOT_STARTED);
    await database.query(
      `UPDATE runtime_run_steps SET finished_at = now(), given_up = (run_id = 'ends too') WHERE finished_at IS NULL AND step_key = 'loop#3/asks'`,
    );
    expect(await refusal('ends well')).toBeNull();
    expect(await refusal('ends too')).toBe(NOT_STARTED);
  });

  it('are those of all calls of one workflow in a run together, and of no other', async () => {
    const [called, other] = [newId(), newId()];
    for (const id of [called, other]) {
      await database.query(`INSERT INTO workflows (id, name) VALUES ($1, 'called')`, [id]);
    }
    for (const root of ['calls', 'calls on']) {
      await insertRun(root);
      for (const [i, call] of runs.three!.slice(1).entries()) {
        await insertRun(`${root} ${i}`, root, called);
        await insertRounds(`${root} ${i}`, [call]);
      }
      await insertRun(`${root} last`, root, root === 'calls' ? other : called);
      await insertRounds(`${root} last`, [['ended', 8, 9]]);
    }
    ends = new UncleanEnds(database);
    await ends.begin(5_000);
    expect(await refusal('calls', called, 'calls next')).toBe(NOT_STARTED);
    expect(await refusal('calls', other, 'calls other')).toBeNull();
    expect(await refusal('calls')).toBeNull();
    expect(await refusal('calls on', called, 'calls on next')).toBeNull();
  });
});

describe('a step that calls a workflow in which one sleeps (e2e)', () => {
  let database: DataSource;
  let user = '';

  beforeAll(async () => {
    database = await new DataSource({
      type: 'postgres',
      url: await createE2eDatabase(ADMIN_URL),
    }).initialize();
    user = newId();
    await database.query(`INSERT INTO users (id, email, name) VALUES ($1, 'calls@example.com', 'Calls')`, [
      user,
    ]);
  }, 120_000);

  afterAll(() => database.destroy());

  /** Where a crash finds the call: before the called run's step has begun again, or with that asleep. */
  type Crash = 'before' | 'asleep';
  const [before, asleep] = ['before', 'asleep'] as const;

  /** The strikes of a call in a run of its own after `crashes`, one start each, and whether it was given up. */
  const after = async (
    crashes: readonly Crash[],
    kind = 'callWorkflow',
    depth = 1,
  ): Promise<[number, boolean]> => {
    const root = newId();
    const calls = Array.from({ length: depth }, (_, i) => (i === 0 ? root : `${root}-${i}`));
    const called = `${root}-${depth}`;
    const calledBy = kind === 'agent' ? 'call#1:tool:toolu_1' : 'call';
    for (const [i, id] of [...calls, called].entries()) {
      await database.query(
        `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, parent_run_id, parent_step_key)
         VALUES ($1, $1, $2, 'p', 'running', $3, $4)`,
        [id, user, i === 0 ? null : calls[i - 1], i === 0 ? null : calledBy],
      );
    }
    const begins = (run: string, step: string, itsKind: string) =>
      database.query(
        `INSERT INTO runtime_run_steps (id, run_id, step_key, node_id, kind, status, begun_in)
         SELECT $1, $2, $3, $3, $4, 'running', starts FROM instance_state
         ON CONFLICT (run_id, step_key) DO UPDATE SET begun_in = EXCLUDED.begun_in`,
        [newId(), run, step, itsKind],
      );
    await new UncleanEnds(database).begin(5_000);
    for (const crash of crashes) {
      await begins(calls.at(-1)!, 'call', kind);
      for (const id of calls.slice(0, -1)) await begins(id, 'call', kind);
      if (crash === 'asleep') await begins(called, 'nap', 'waitForDuration');
      await new UncleanEnds(database).begin(5_000);
    }
    const rows = await database.query<Array<{ strikes: number; given_up: boolean }>>(
      `SELECT strikes, given_up FROM runtime_run_steps WHERE run_id = $1 AND step_key = 'call'`,
      [calls.at(-1)],
    );
    return [rows[0]!.strikes, rows[0]!.given_up];
  };

  it.each<[string, Crash[], number]>([
    ['none from a crash before that one has begun again', [asleep, before], 0],
    [
      'none from any number of them, with that one asleep in between',
      Array(8).fill([asleep, before]).flat(),
      0,
    ],
    ['one from a second in a row', [asleep, before, before], 1],
    ['none any more once that one is asleep again', [asleep, before, before, before, asleep], 0],
    ['one from a crash before anything began inside', [before], 1],
  ])('gets %s', async (_, crashes, strikes) => {
    expect(await after(crashes)).toEqual([strikes, false]);
    expect(await after(crashes, 'agent')).toEqual([strikes, false]);
    expect(await after(crashes, 'callWorkflow', 2)).toEqual([strikes, false]);
  });

  it('is given up where the service goes down each time it takes the called run up again', async () => {
    expect(await after([before, before, before])).toEqual([3, true]);
    expect(await after([asleep, before, before, before])).toEqual([2, false]);
    expect(await after([asleep, before, before, before, before])).toEqual([3, true]);
  });
});

describe('counting the steps at work in a full workspace (e2e)', () => {
  const [CALLS, ASLEEP, WAITING] = [10_000, 1_000, 1_000] as const;
  const LIMIT_MS = 3_000;
  let database: DataSource;
  let user = '';

  beforeEach(async () => {
    database = await new DataSource({
      type: 'postgres',
      url: await createE2eDatabase(ADMIN_URL),
    }).initialize();
    user = newId();
    await database.query(`INSERT INTO users (id, email, name) VALUES ($1, 'full@example.com', 'Full')`, [
      user,
    ]);
    for (const table of ['runtime_runs', 'runtime_run_steps']) {
      await database.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
    }
  }, 60_000);

  afterEach(() => database.destroy());

  /** `count` runs, each called by its own of `calledBy` when given, with one step each. */
  const insertRuns = async (
    name: string,
    count: number,
    step: { key: string; kind: string; rows?: number },
    { status = 'running', calledBy = null as string | null } = {},
  ) => {
    await database.query(
      `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, parent_run_id, parent_step_key)
       SELECT $1 || n, $1 || n, $2, 'p', $3, $4 || n, CASE WHEN $4::text IS NULL THEN NULL ELSE 'call' END
         FROM generate_series(1, $5::int) n`,
      [name, user, status, calledBy, count],
    );
    await database.query(
      `INSERT INTO runtime_run_steps (id, run_id, step_key, node_id, kind, status, begun_in)
       SELECT gen_random_uuid(), $1 || n, $2, $2, $3, $4, 1 FROM generate_series(1, $5::int) n`,
      [name, step.key, step.kind, status, step.rows ?? count],
    );
  };

  const analyze = () => database.query('ANALYZE runtime_runs, runtime_run_steps');

  it.each(['none', 'from when nearly every run had ended', 'up to date'])(
    'is done in a moment, with statistics that are: %s',
    async (statistics) => {
      await insertRuns('ended', 5_000, { key: 'done', kind: 'action' }, { status: 'completed' });
      if (statistics.startsWith('from')) await analyze();
      await insertRuns('waits', WAITING, { key: 'ok', kind: 'waitForEvent' });
      await insertRuns('calls', CALLS, { key: 'call', kind: 'callWorkflow' });
      const nap = { key: 'nap', kind: 'waitForDuration', rows: ASLEEP };
      await insertRuns('called', CALLS, nap, { calledBy: 'calls' });
      if (statistics.startsWith('up')) await analyze();
      await database.query(`UPDATE instance_state SET starts = 1`);

      for (let crash = 1; crash <= 3; crash++) {
        await new UncleanEnds(database).begin(5_000, LIMIT_MS);
        await database.query(
          `UPDATE runtime_run_steps SET begun_in = (SELECT starts FROM instance_state) WHERE status = 'running'`,
        );
      }
      expect(
        await database.query(
          `SELECT step_key, strikes, given_up, count(*)::int AS steps FROM runtime_run_steps
            WHERE status = 'running' GROUP BY 1, 2, 3 ORDER BY 1, 2`,
        ),
      ).toEqual([
        { step_key: 'call', strikes: 0, given_up: false, steps: ASLEEP },
        { step_key: 'call', strikes: 3, given_up: true, steps: CALLS - ASLEEP },
        { step_key: 'nap', strikes: 0, given_up: false, steps: ASLEEP },
        { step_key: 'ok', strikes: 0, given_up: false, steps: WAITING },
      ]);
    },
    60_000,
  );

  it('is cut off when it takes too long, and the start goes on without it and says so', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await insertRuns('asks', 1, { key: 'asks', kind: 'action' });
    await database.query(`UPDATE instance_state SET starts = 1`);
    const strikes = async () =>
      (await database.query<Array<{ strikes: number }>>(`SELECT strikes FROM runtime_run_steps`))[0]!.strikes;
    const holder = database.createQueryRunner();
    await holder.startTransaction();
    try {
      await holder.query('LOCK TABLE runtime_run_steps IN SHARE MODE');
      const cutOff = new UncleanEnds(database);
      await cutOff.begin(60_000, 300);
      expect(cutOff.thisStart).toBe('2');
      expect(warned.mock.calls.flat()).toContain(
        "Couldn't count the steps that were running when the service ended: canceling statement due to statement timeout",
      );
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
      warned.mockRestore();
    }
    expect(await strikes()).toBe(0);
    await database.query(`UPDATE runtime_run_steps SET begun_in = 2`);
    await new UncleanEnds(database).begin(5_000);
    expect(await strikes()).toBe(1);
  }, 60_000);
});

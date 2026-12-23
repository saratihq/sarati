import { ThrottlerStorage } from '@nestjs/throttler';
import request from 'supertest';

import { DbosRuntime } from '../src/dbos/dbos-runtime';
import { HeldData } from '../src/runtime/held-data';
import { RunRecorderService } from '../src/runtime/run-recorder.service';
import { ir, irNode } from './support/golden-docs';
import { bootLimitsApp, edgeOn, type LimitsApp, until } from './support/limits-fixture';

const MAX = 2_000_000;
const SHARE = MAX / 2;
const TOPIC = 'approval';
const SHARE_FULL =
  "This workspace's unfinished runs — running, or waiting on an approval or a timer — hold as much data as one workspace may (976.6 KB). Finish or cancel some, then try again; an operator can raise UNFINISHED_RUNS_MAX_BYTES.";
const ALL_FULL =
  'The unfinished runs on this server — running, or waiting on an approval or a timer — hold as much data as it has room for (1.9 MB). Try again when some have finished; an operator can raise UNFINISHED_RUNS_MAX_BYTES.';
const RESULT_REFUSED =
  'This step did its work, but its result was not kept: the unfinished runs on this server hold as much data as it has room for (1.9 MB), and this run has taken more than an even share since. Running it again does that work a second time. Return less from each step; an operator can raise UNFINISHED_RUNS_MAX_BYTES.';

const APPROVE = { kind: 'waitForEvent', id: 'approve', topic: TOPIC, timeoutMs: 600_000 };
const returning = (id: string, bytes: number) => ({
  kind: 'code',
  id,
  language: 'js',
  code: `return 'x'.repeat(${bytes});`,
  onError: 'continue',
});

/** What every unfinished run holds together, against UNFINISHED_RUNS_MAX_BYTES (in process, DBOS on, mock auth). */
describe('the data all unfinished runs hold together (e2e, DBOS on)', () => {
  let limits: LimitsApp;
  const orgs: string[] = [];
  const started = new Map<string, string | undefined>();
  const http = () => request(limits.app.getHttpServer());

  const row = async (runId: string): Promise<{ status: string } | undefined> =>
    (await limits.db.query<{ status: string }>(`SELECT status FROM runtime_runs WHERE run_id = $1`, [runId]))
      .rows[0];

  const held = (): number => Reflect.get(limits.app.get(HeldData), 'total') as number;

  /** Start a run holding `bytes` of trigger data, twice over with its stored copy, that goes on to an approval and then `after`. */
  const start = async (
    runId: string,
    bytes: number,
    org?: string,
    nodes: unknown[] = [],
    after: unknown[] = [],
  ) => {
    let req = http().post('/api/runs/async');
    if (org) req = req.set('X-Org-Id', org);
    const res = await req.send({
      run_id: runId,
      plan: { id: `plan-${runId}`, nodes: [...nodes, APPROVE, ...after] },
      trigger_payload: { text: 'x'.repeat(bytes) },
    });
    if (res.status === 201) started.set(runId, org);
    return res;
  };

  const parked = async (
    runId: string,
    bytes: number,
    org?: string,
    nodes?: unknown[],
    after?: unknown[],
  ): Promise<void> => {
    const res = await start(runId, bytes, org, nodes, after);
    expect({ status: res.status, detail: res.body.detail as unknown }).toEqual({ status: 201 });
    await until(async () => (await row(runId))?.status === 'waiting', `${runId} parked`);
  };

  const approve = async (runId: string, payload: unknown = {}) => {
    let req = http().post(`/api/runs/${runId}/events`);
    const org = started.get(runId);
    if (org) req = req.set('X-Org-Id', org);
    return req.send({ topic: TOPIC, payload });
  };

  const finish = async (runId: string): Promise<void> => {
    expect((await approve(runId)).status).toBe(200);
    await until(async () => (await row(runId))?.status === 'completed', `${runId} completed`);
    started.delete(runId);
  };

  const outputs = async (runId: string): Promise<Record<string, unknown>> => {
    const { rows } = await limits.db.query<{ step_key: string; error: string | null; status: string }>(
      `SELECT s.step_key, s.status, s.error FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id WHERE r.run_id = $1`,
      [runId],
    );
    return Object.fromEntries(rows.map(({ step_key, status, error }) => [step_key, error ?? status]));
  };

  /** Whether a wait of the run takes an event on `topic`: its step reads "running" a moment before that. */
  const waitsOn = async (runId: string, topic: string): Promise<boolean> => {
    const { rowCount } = await limits.db.query(
      `SELECT 1 FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id WHERE r.run_id = $1 AND s.waiting_topic = $2`,
      [runId, topic],
    );
    return rowCount === 1;
  };

  const expectRefused = (
    res: request.Response,
    whose: 'instance' | 'workspace',
    max: number,
    detail: string,
  ) => {
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.body).toEqual({
      code: 'workspace_run_limit',
      limit: `${whose}.unfinished_bytes`,
      max,
      retry_after_s: 30,
      detail,
    });
  };

  beforeAll(async () => {
    // Without the limit on how many runs a minute one route starts, which these tests together pass.
    const unlimited = { totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 };
    limits = await bootLimitsApp({ UNFINISHED_RUNS_MAX_BYTES: String(MAX) }, (builder) =>
      builder.overrideProvider(ThrottlerStorage).useValue({ increment: () => Promise.resolve(unlimited) }),
    );
    for (const name of ['Second workspace', 'Third workspace']) {
      orgs.push((await http().post('/api/orgs').send({ name }).expect(201)).body.id as string);
    }
  }, 60_000);

  afterAll(() => limits.close(), 60_000);

  afterEach(async () => {
    const left = [...started.keys()];
    await Promise.all(
      left.map((runId) => until(async () => (await row(runId))?.status === 'waiting', runId)),
    );
    await Promise.all(left.map(finish));
    started.clear();
    await until(() => Promise.resolve(held() === 0), 'everything the runs held given back');
  }, 60_000);

  it('refuses a run past half the maximum for its workspace 429, recording nothing, admits another workspace’s, and takes it once one has finished', async () => {
    await parked('share-1', 300_000);

    const refused = await start('share-2', 300_000);

    expectRefused(refused, 'workspace', SHARE, SHARE_FULL);
    expect(await row('share-2')).toBeUndefined();
    await parked('share-elsewhere', 300_000, orgs[0]);
    await finish('share-1');
    await parked('share-2', 300_000);
  }, 60_000);

  it('refuses a run past the maximum for all workspaces together 429, recording nothing, though its own holds nothing', async () => {
    await parked('sum-1', 440_000);
    await parked('sum-2', 440_000, orgs[0]);

    const refused = await start('sum-3', 100_000, orgs[1]);

    expectRefused(refused, 'instance', MAX, ALL_FULL);
    expect(await row('sum-3')).toBeUndefined();
    await parked('sum-small', 10, orgs[1]);
  }, 60_000);

  it('admits exactly one of two runs that start at once on room for one', async () => {
    const answers = await Promise.all([start('race-1', 300_000), start('race-2', 300_000)]);

    expect(answers.map(({ status }) => status).sort()).toEqual([201, 429]);
  }, 60_000);

  it('never refuses a run sent again on its id, nor counts it twice', async () => {
    await parked('resent', 440_000);

    expect((await start('resent', 440_000)).status).toBe(201);
    expect((await start('resent', 440_000)).status).toBe(201);

    await finish('resent');
    await parked('after-resent', 440_000);
  }, 60_000);

  it('answers a run sent again on its id as ever when the runs hold more than the maximum, counting nothing', async () => {
    await parked(
      'passes',
      10,
      undefined,
      ['one', 'two', 'three'].map((id) => returning(id, 900_000)),
    );
    const before = held();
    expect(before).toBeGreaterThan(MAX);

    const again = await start('passes', 10);

    expect({ status: again.status, detail: again.body.detail as unknown }).toEqual({ status: 201 });
    expect(held()).toBe(before);
    expect((await start('new', 10, orgs[0])).status).toBe(429);
  }, 60_000);

  it('gives back the room of a run cancelled while it waits', async () => {
    await parked('cancelled', 440_000);
    started.delete('cancelled');
    await http().post('/api/runs/cancelled/cancel').expect(200);

    // DBOS looks for a cancel every few seconds, and the run holds its data until then.
    const again = async (): Promise<boolean> => {
      if ((await start('after-cancelled', 440_000)).status === 201) return true;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return false;
    };
    await until(again, 'its room given back', 6);
    await until(async () => (await row('after-cancelled'))?.status === 'waiting', 'after-cancelled parked');
  }, 60_000);

  it('gives back the room of a run that could not be recorded, or not started', async () => {
    const recorder = jest
      .spyOn(limits.app.get(RunRecorderService), 'runsAdmitted')
      .mockImplementationOnce((runs, assertRoom) => {
        assertRoom!(runs.map(() => true));
        return Promise.reject(new Error('the commit failed'));
      });
    expect((await start('unrecorded', 440_000)).status).toBe(500);
    recorder.mockRestore();

    const engine = jest
      .spyOn(limits.app.get(DbosRuntime), 'startDurably')
      .mockRejectedValueOnce(new Error('the start failed'));
    expect((await start('unstarted', 440_000)).status).toBe(500);
    engine.mockRestore();

    await parked('after-failures', 440_000);
  }, 60_000);

  it('answers a webhook with no room for its run 429 with Retry-After, starting nothing', async () => {
    const hook = await http()
      .post('/api/deploy')
      .send({
        workflow_json: {
          ...ir(
            [
              irNode('trigger', 'orchestr:webhook', {}),
              irNode('gate', 'orchestr:wait_for_event', { topic: TOPIC, timeout_ms: 600_000 }),
            ],
            [edgeOn('trigger', 'gate')],
          ),
          name: 'hooked',
        },
      })
      .expect(201);
    const send = () =>
      http()
        .post(`/api/hooks/${hook.body.workflow_id as string}/production`)
        .send({ text: 'x'.repeat(150_000) });
    const runs = async (): Promise<string[]> =>
      (
        await limits.db.query<{ run_id: string }>(
          `SELECT run_id FROM runtime_runs WHERE workflow_id = $1 AND status IN ('running', 'waiting')`,
          [hook.body.workflow_id],
        )
      ).rows.map(({ run_id }) => run_id);

    expect((await send()).status).toBe(202);
    const refused = await send();

    expectRefused(refused, 'workspace', SHARE, SHARE_FULL);
    expect(await runs()).toHaveLength(1);
    for (const runId of await runs()) {
      await until(async () => (await row(runId))?.status === 'waiting', 'the webhook’s run parked');
      started.set(runId, undefined);
    }
  }, 60_000);

  it('takes the result of a run approved once others have filled the memory, though it had collected more than an even share before', async () => {
    const pays = { kind: 'code', id: 'pay', language: 'js', code: "return 'paid';" };
    await parked('approved', 10, undefined, [returning('collected', 900_000)], [pays]);
    await parked('fills', 10, orgs[0], [returning('one', 600_000)]);
    await parked('fills-too', 10, orgs[1], [returning('one', 600_000)]);
    expect(held()).toBeGreaterThan(MAX);

    await finish('approved');

    expect(await outputs('approved')).toMatchObject({ pay: 'completed' });
  }, 60_000);

  it('refuses a result past the maximum to the run that has taken more than an even share since, still takes one from another, and lets the full one be approved', async () => {
    await parked('small', 10, orgs[0], [], [returning('one', 300_000)]);
    await parked('collects', 10, undefined, [
      returning('first', 900_000),
      returning('second', 900_000),
      returning('third', 900_000),
      returning('fourth', 900_000),
    ]);
    expect(await outputs('collects')).toMatchObject({
      first: 'completed',
      second: 'completed',
      third: 'completed',
      fourth: RESULT_REFUSED,
    });

    await finish('small');
    expect(await outputs('small')).toMatchObject({ one: 'completed' });
    await finish('collects');
  }, 60_000);

  it('refuses a called workflow whose start there is no room for, as its caller’s step’s error, and runs it once there is', async () => {
    const child = await http()
      .post('/api/deploy')
      .send({
        workflow_json: ir(
          [
            irNode('trigger', 'orchestr:tool_trigger', {
              tool_name: 'measures',
              description: 'Measures a text',
              inputs: [{ name: 'text', type: 'string', description: 'The text', required: true }],
            }),
            irNode('length', 'orchestr:code', { language: 'js', code: 'return 1;' }),
          ],
          [edgeOn('trigger', 'length')],
        ),
      })
      .expect(201);
    const calling = async (runId: string, bytes: number): Promise<void> => {
      const results = ['one', 'two', 'three'].map((id) =>
        irNode(id, 'orchestr:code', { language: 'js', code: `return 'x'.repeat(${bytes});` }),
      );
      const call = irNode('call', 'orchestr:call_workflow', {
        workflow_id: child.body.workflow_id as string,
        input: { text: '{{one}}{{two}}' },
        onError: 'continue',
      });
      const gate = irNode('gate', 'orchestr:wait_for_event', { topic: TOPIC, timeout_ms: 600_000 });
      const edges = [
        edgeOn('one', 'two'),
        edgeOn('two', 'three'),
        edgeOn('three', 'call'),
        edgeOn('call', 'gate'),
      ];
      const res = await http()
        .post('/api/runs/async')
        .send({ run_id: runId, workflow_ir: ir([...results, call, gate], edges) });
      expect({ status: res.status, detail: res.body.detail as unknown }).toEqual({ status: 201 });
      started.set(runId, undefined);
      await until(async () => (await row(runId))?.status === 'waiting', `${runId} parked`);
    };

    await calling('calls-full', 900_000);
    expect(String((await outputs('calls-full')).call)).toContain(
      'The called workflow was not started: the unfinished runs on this server hold as much data',
    );
    const calledSteps = async (): Promise<string[]> =>
      (
        await limits.db.query<{ status: string }>(
          `SELECT s.status FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id WHERE r.workflow_id = $1`,
          [child.body.workflow_id],
        )
      ).rows.map(({ status }) => status);
    expect(await calledSteps()).toEqual([]);
    // Begun by this process, it would be judged again if its step called it again.
    const { rows: refusedCalls } = await limits.db.query<{ id: string }>(
      `SELECT id FROM runtime_runs WHERE workflow_id = $1`,
      [child.body.workflow_id],
    );
    expect(refusedCalls).toHaveLength(1);
    expect(await limits.app.get(RunRecorderService).begunEarlier(refusedCalls[0]!.id)).toBe(false);
    await finish('calls-full');

    await calling('calls', 100_000);
    expect(await outputs('calls')).toMatchObject({ call: 'completed' });
    expect(await calledSteps()).toEqual(['completed']);
    await finish('calls');

    // More than half of the maximum, past it: its share is its caller's, the whole, and no part for itself.
    await calling('calls-most', 650_000);
    expect(await outputs('calls-most')).toMatchObject({ call: 'completed' });
  }, 60_000);

  it('goes on taking results from a run that started from more than an even share, as those kept across an upgrade do', async () => {
    await parked('starts-large', 440_000);
    await parked('starts-large-too', 440_000, orgs[0], [returning('then', 300_000)]);

    expect(await outputs('starts-large-too')).toMatchObject({ then: 'completed' });
  }, 60_000);

  it('counts a decision’s data once, and not at all when no wait took it', async () => {
    const again = { ...APPROVE, id: 'again', topic: 'second' };
    await parked('counted', 10, undefined, [], [again]);
    const before = held();

    const unknown = await http()
      .post('/api/runs/counted/events')
      .send({ topic: 'elsewhere', payload: { text: 'x'.repeat(100_000) } });
    expect(unknown.status).toBe(409);
    expect(held()).toBe(before);

    expect((await approve('counted', { text: 'x'.repeat(100_000) })).status).toBe(200);
    await until(() => waitsOn('counted', 'second'), 'the second wait parked');
    expect(held() - before).toBeGreaterThanOrEqual(100_000);
    expect(held() - before).toBeLessThan(101_000);

    await http().post('/api/runs/counted/events').send({ topic: 'second', payload: {} }).expect(200);
    await until(async () => (await row('counted'))?.status === 'completed', 'counted completed');
    started.delete('counted');
  }, 60_000);

  it('refuses a decision’s data there is no room for, keeping the run waiting, and takes one without', async () => {
    await parked(
      'decided',
      10,
      undefined,
      ['first', 'second', 'third', 'fourth'].map((id) => returning(id, 900_000)),
    );

    const refused = await approve('decided', { text: 'x'.repeat(400_000) });

    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'unfinished_runs_full' });
    expect(refused.body.detail).toMatch(
      /^This decision was not taken: .*Send less data with it, or decide when/,
    );
    expect((await row('decided'))?.status).toBe('waiting');
    await finish('decided');
  }, 60_000);
});

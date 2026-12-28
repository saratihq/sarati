import request from 'supertest';

import { DbosRuntime } from '../src/dbos/dbos-runtime';
import { ir, irNode } from './support/golden-docs';
import { bootLimitsApp, chain, edgeOn, type LimitsApp } from './support/limits-fixture';

const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

const named = (name: string, node: ReturnType<typeof irNode>) => ({ ...node, name });
const code = (id: string, js: string, more: Record<string, unknown> = {}) =>
  irNode(id, 'orchestr:code', { language: 'js', code: js, ...more });
const loop = (id: string, items: string, more: Record<string, unknown> = {}) =>
  irNode(id, 'orchestr:loop', { items, ...more });

// 1,000 orders are far more than the 16,000 characters a step's row keeps of what it returned.
const ORDERS = `return { orders: Array.from({ length: 1000 }, (_, i) => ({ order: i, email: "c" + i + "@example.com" })) };`;

/** What the run page is told of a loop's rounds, all read back from what the run kept anyway. */
describe("a loop's rounds (e2e, DBOS on)", () => {
  let limits: LimitsApp;
  const http = () => request(limits.app.getHttpServer());

  beforeAll(async () => {
    limits = await bootLimitsApp({ FERNET_KEY: TEST_FERNET_KEY });
  }, 60_000);

  afterAll(async () => {
    await limits.close();
  }, 60_000);

  const run = async (runId: string, nodes: unknown[], edges: unknown[], more: object = {}) => {
    const res = await http()
      .post('/api/runs/from-ir')
      .send({ workflow_ir: ir(nodes, edges), run_id: runId, ...more });
    return res.status;
  };
  const ask = (runId: string, body: object) => http().post(`/api/runs/${runId}/loop-rounds`).send(body);
  const told = async (runId: string, body: object) =>
    (await ask(runId, body).expect(200)).body as Record<string, unknown>;
  const read = async (runId: string) =>
    (await http().get(`/api/runs/${runId}?step_outputs=false`).expect(200)).body as {
      status: string;
      loop_names: Record<string, string>;
      loops_ended: string[];
      steps: Array<{ step_key: string; waiting: unknown }>;
    };
  const untilWaiting = async (runId: string) => {
    for (let i = 0; i < 200 && (await read(runId)).status !== 'waiting'; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await read(runId)).status).toBe('waiting');
  };

  it('counts them all and gives a word for the ones asked about, from a list far larger than the history keeps', async () => {
    const js = 'if (steps.item.order === 3) throw new Error("no such address"); return steps.item.order;';
    await run(
      'long',
      [
        code('first', 'return 1;'),
        code('get', ORDERS),
        named('Each order', loop('each', '{{get.orders}}')),
        code('send', js, { onError: 'continue' }),
      ],
      chain(['first', 'get', 'each', 'send']),
    );
    const { rows } = await limits.db.query(
      `SELECT output ->> 'truncated' AS cut FROM runtime_run_steps WHERE run_id LIKE '%:long' AND step_key = 'get'`,
    );
    expect(rows).toEqual([{ cut: 'true' }]);

    expect((await read('long')).loop_names).toEqual({ each: 'Each order' });
    expect(await told('long', { loop: 'each' })).toEqual({ rounds: 1000, words: {} });
    expect(await told('long', { loop: 'each', rounds: [3, 999, 1000] })).toEqual({
      rounds: 1000,
      words: { 3: 'c3@example.com', 999: 'c999@example.com' },
    });
    expect(await told('long', { loop: 'each', text: 'C99' })).toEqual({
      rounds: 1000,
      words: {},
      found: [99, 990, 991, 992, 993, 994, 995, 996, 997, 998, 999],
    });
  }, 60_000);

  it('reads the list of a loop in a loop, made from the round around it and from a step in that round', async () => {
    await run(
      'nested',
      [
        code('get', 'return [{ name: "Ana", lines: ["mug", "tea"] }, { name: "Ben", lines: ["card"] }];'),
        named('Each order', loop('each', '{{get}}', { item_var: 'order' })),
        code(
          'look',
          'const { name, lines } = steps.order; return { found: lines.map((l) => ({ title: l + " of " + name })) };',
        ),
        named('Each line', loop('line', '{{order.lines}}')),
        code('check', 'return steps.item;'),
        named('Each found', loop('again', '{{look.found}}')),
        code('tell', 'return steps.item;'),
      ],
      [
        edgeOn('get', 'each'),
        edgeOn('each', 'look'),
        edgeOn('look', 'line'),
        edgeOn('line', 'check'),
        edgeOn('look', 'again'),
        edgeOn('again', 'tell'),
      ],
    );

    const { steps, loop_names, loops_ended } = await read('nested');
    expect(steps.map((s) => s.step_key)).toContain('each#1/line#0/check');
    expect(loop_names).toEqual({ each: 'Each order', line: 'Each line', again: 'Each found' });
    expect([...loops_ended].sort()).toEqual([
      'each',
      'each#0/again',
      'each#0/line',
      'each#1/again',
      'each#1/line',
    ]);
    expect(await told('nested', { loop: 'each', rounds: [0, 1] })).toEqual({
      rounds: 2,
      words: { 0: 'Ana', 1: 'Ben' },
    });
    expect(await told('nested', { loop: 'each#0/line', rounds: [0, 1] })).toEqual({
      rounds: 2,
      words: { 0: 'mug', 1: 'tea' },
    });
    expect(await told('nested', { loop: 'each#1/line', rounds: [0] })).toEqual({
      rounds: 1,
      words: { 0: 'card' },
    });
    expect(await told('nested', { loop: 'each#1/again', rounds: [0] })).toEqual({
      rounds: 1,
      words: { 0: 'card of Ben' },
    });
  });

  it("reads a list the trigger sent, while the run waits, once it failed and once it is through, and one in the workflow's own words", async () => {
    const rows = [{ email: 'ana@example.com' }, { email: 'ben@example.com' }];
    const trigger = { trigger_payload: { rows } };
    const both = { rounds: 2, words: { 0: 'ana@example.com', 1: 'ben@example.com' } };
    const asked = { loop: 'each', rounds: [0, 1] };
    const each = loop('each', '{{trigger.rows}}');

    await http()
      .post('/api/runs/async')
      .send({
        workflow_ir: ir(
          [each, irNode('hold', 'orchestr:wait_for_duration', { amount: 1, unit: 'hours' })],
          chain(['each', 'hold']),
        ),
        run_id: 'parked',
        ...trigger,
      })
      .expect(201);
    await untilWaiting('parked');
    expect(await told('parked', asked)).toEqual(both);
    // Left waiting, it would hold up the stop at the end.
    await http().post('/api/runs/parked/cancel').expect(200);

    expect(
      await run('broke', [each, code('no', 'throw new Error("no");')], chain(['each', 'no']), trigger),
    ).not.toBe(201);
    expect(await told('broke', asked)).toEqual(both);

    await run('through', [each, code('yes', 'return 1;')], chain(['each', 'yes']), trigger);
    expect(await told('through', asked)).toEqual(both);

    await run(
      'written',
      [loop('each', '["ana", "ben", 7]'), code('yes', 'return 1;')],
      chain(['each', 'yes']),
    );
    expect(await told('written', { loop: 'each', rounds: [0, 2] })).toEqual({
      rounds: 3,
      words: { 0: 'ana', 2: '7' },
    });
  }, 60_000);

  it('reads the list a loop fell back to when the step meant to give it failed, or never ran', async () => {
    const spare = code('spare', 'return ["spare"];');
    const after = [loop('each', '{{get.orders ?? spare}}'), code('use', 'return steps.item;')];
    const edges = [edgeOn('spare', 'get'), edgeOn('get', 'each'), edgeOn('each', 'use')];
    const one = { rounds: 1, words: { 0: 'spare' } };
    await run(
      'failed',
      [spare, code('get', 'throw new Error("down");', { onError: 'continue' }), ...after],
      edges,
    );
    expect(await told('failed', { loop: 'each', rounds: [0] })).toEqual(one);

    await run(
      'skipped',
      [
        spare,
        irNode('if', 'orchestr:if', { left: '1', op: 'eq', right: '2' }),
        code('get', 'return {};'),
        ...after,
      ],
      [
        edgeOn('spare', 'if'),
        edgeOn('if', 'get', 0),
        edgeOn('spare', 'each'),
        edgeOn('get', 'each'),
        edgeOn('each', 'use'),
      ],
    );
    expect(await told('skipped', { loop: 'each', rounds: [0] })).toEqual(one);
  });

  it('does not know the list before the step that gives it is through, nor where the run never came as far as the loop', async () => {
    const spare = code('spare', 'return ["spare"];');
    const hour = (id: string) => irNode(id, 'orchestr:wait_for_duration', { amount: 1, unit: 'hours' });
    const after = [loop('each', '{{get.orders ?? spare}}'), code('use', 'return steps.item;')];
    const asked = { loop: 'each', rounds: [0] };
    const unknown = { rounds: null, words: {} };
    const parked: Array<[string, unknown[], string[]]> = [
      ['still-out', [spare, hour('get'), ...after], ['spare', 'get', 'each', 'use']],
      [
        'not-begun',
        [spare, hour('hold'), code('get', 'return {};'), ...after],
        ['spare', 'hold', 'get', 'each', 'use'],
      ],
    ];
    for (const [run_id, nodes, order] of parked) {
      await http()
        .post('/api/runs/async')
        .send({ workflow_ir: ir(nodes, chain(order)), run_id })
        .expect(201);
      await untilWaiting(run_id);
      expect([run_id, await told(run_id, asked)]).toEqual([run_id, unknown]);
      await http().post(`/api/runs/${run_id}/cancel`).expect(200);
      expect([run_id, await told(run_id, asked)]).toEqual([run_id, unknown]);
    }

    await run(
      'never-came',
      [spare, code('get', 'throw new Error("down");'), ...after],
      chain(['spare', 'get', 'each', 'use']),
    );
    expect(await told('never-came', asked)).toEqual(unknown);

    // It did fall back here, though the run failed in the first round.
    await run(
      'broke-inside',
      [spare, code('get', 'return null;'), after[0], code('use', 'throw new Error("no");')],
      chain(['spare', 'get', 'each', 'use']),
    );
    expect(await told('broke-inside', asked)).toEqual({ rounds: 1, words: { 0: 'spare' } });
  }, 60_000);

  it('takes no other list for the one a failed step handed on instead', async () => {
    await run(
      'handed-on',
      [
        code('spare', 'return ["spare"];'),
        code('get', 'throw new Error("down");', { onError: 'continue' }),
        loop('each', '{{get.error ?? spare}}'),
        code('use', 'return steps.item;'),
      ],
      chain(['spare', 'get', 'each', 'use']),
    );
    expect(await told('handed-on', { loop: 'each', rounds: [0] })).toEqual({ rounds: null, words: {} });
  });

  it('says it does not know, never a number, where the list is not kept', async () => {
    const unknown = { rounds: null, words: {} };
    await run(
      'gone',
      [code('get', ORDERS), loop('each', '{{get.orders}}'), code('use', 'return 1;')],
      chain(['get', 'each', 'use']),
    );
    await limits.db.query(
      `UPDATE runtime_run_steps SET output = jsonb_set(output::jsonb, '{size_chars}', '99999')::json
        WHERE run_id LIKE '%:gone' AND step_key = 'get'`,
    );
    expect(await told('gone', { loop: 'each', rounds: [0], text: 'c1' })).toEqual({ ...unknown, found: [] });

    // A loop over what another loop gave leaves that nowhere while the run has not completed.
    await run(
      'other',
      [
        code('spare', 'return { list: ["spare"] };'),
        loop('first', '["a", "b"]'),
        code('one', 'return steps.item;'),
        loop('second', '{{spare.none ?? first ?? spare.list}}'),
        code('two', 'throw new Error("no");'),
      ],
      [
        edgeOn('spare', 'first'),
        edgeOn('first', 'one'),
        edgeOn('first', 'second', 1),
        edgeOn('second', 'two'),
      ],
    );
    expect(await told('other', { loop: 'first' })).toEqual({ rounds: 2, words: {} });
    expect(await told('other', { loop: 'second' })).toEqual(unknown);

    await run(
      'again',
      [
        named(
          'Try until it works',
          irNode('try', 'orchestr:loop', {
            mode: 'while',
            condition: { left: '{{loopRound}}', op: 'lt', right: 2 },
            max_iterations: 5,
          }),
        ),
        code('go', 'return 1;'),
      ],
      chain(['try', 'go']),
    );
    expect((await read('again')).loop_names).toEqual({ try: 'Try until it works' });
    expect(await told('again', { loop: 'try', rounds: [0] })).toEqual(unknown);
  }, 60_000);

  describe('that ran no step in its last rounds', () => {
    // Ten rounds, of which the last three run nothing.
    const ten = [
      code('get', 'return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];'),
      loop('each', '{{get}}'),
      irNode('some', 'orchestr:if', { left: '{{item}}', op: 'lt', right: '7' }),
      code('send', 'return 1;'),
    ];
    const inside = [edgeOn('get', 'each'), edgeOn('each', 'some'), edgeOn('some', 'send')];
    const approval = irNode('ask', 'orchestr:wait_for_event', { topic: 'ok', timeout_ms: 600_000 });
    const begun = (steps: Array<{ step_key: string }>) =>
      steps.filter(({ step_key }) => step_key.startsWith('each#')).length;
    const parked = async (runId: string, nodes: unknown[], edges: unknown[]) => {
      await http()
        .post('/api/runs/async')
        .send({ workflow_ir: ir(nodes, edges), run_id: runId })
        .expect(201);
      await untilWaiting(runId);
      for (let i = 0; i < 100 && begun((await read(runId)).steps) < 7; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return read(runId);
    };

    it('is known to be through while a step behind it waits, past an If, and once that ended the run', async () => {
      const nodes = [
        ...ten,
        irNode('all', 'orchestr:if', { left: '1', op: 'eq', right: '1' }),
        approval,
        code('no', 'throw new Error("no such person");'),
      ];
      const edges = [...inside, edgeOn('each', 'all', 1), edgeOn('all', 'ask'), edgeOn('ask', 'no')];
      const waiting = await parked('behind', nodes, edges);
      expect([begun(waiting.steps), waiting.loops_ended]).toEqual([7, ['each']]);
      expect(await told('behind', { loop: 'each' })).toEqual({ rounds: 10, words: {} });

      await http().post('/api/runs/behind/events').send({ topic: 'ok', payload: {} }).expect(200);
      for (let i = 0; i < 200 && (await read('behind')).status !== 'error'; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(await read('behind')).toMatchObject({ status: 'error', loops_ended: ['each'] });
    }, 60_000);

    it('is not claimed to be through while something beside it waits, or where the run was ended there', async () => {
      const waiting = await parked('beside', [...ten, approval], [...inside, edgeOn('get', 'ask')]);
      expect([begun(waiting.steps), waiting.loops_ended]).toEqual([7, []]);
      const { rows } = await limits.db.query<{ run_id: string; delivery_topic: string }>(
        `SELECT run_id, delivery_topic FROM runtime_run_steps WHERE run_id LIKE '%:beside' AND step_key = 'ask'`,
      );
      await http().post('/api/runs/beside/cancel').expect(200);
      expect(await read('beside')).toMatchObject({ status: 'cancelled', loops_ended: [] });
      // Woken, as a wait sees a cancel only when it next looks, and outlives the run where the loop saw it first.
      await limits.app.get(DbosRuntime).sendEvent(rows[0]!.run_id, rows[0]!.delivery_topic, null);
    }, 60_000);

    it('is through in a run that completed, and not in one a round of it ended', async () => {
      await run('all', ten, inside);
      expect(await read('all')).toMatchObject({ status: 'completed', loops_ended: ['each'] });
      const broken = code('send', 'if (steps.item === 3) throw new Error("no"); return 1;');
      await run('broken', [...ten.slice(0, 3), broken], inside);
      expect(await read('broken')).toMatchObject({ status: 'error', loops_ended: [] });
    }, 60_000);

    it('is not claimed to be through where an error lane ended the run, which then completed', async () => {
      const step = (id: string, js: string, more = {}) => ({
        kind: 'code',
        id,
        language: 'js',
        code: js,
        ...more,
      });
      const send = step('send', 'if (steps.item === 3) throw new Error("no"); return 1;', {
        onErrorBranch: [step('tell', 'return 1;')],
      });
      const each = { kind: 'forEach', id: 'each', items: [1, 2, 3, 4, 5], itemVar: 'item', body: [send] };
      await http()
        .post('/api/runs')
        .send({ plan: { id: 'plan-lane', nodes: [each] }, run_id: 'lane' })
        .expect(201);
      const { status, steps, loops_ended } = await read('lane');
      expect([status, steps.map((s) => s.step_key), loops_ended]).toEqual([
        'completed',
        ['each#0/send', 'each#1/send', 'each#2/send', 'each#2/send#error/tell'],
        [],
      ]);
      expect(await told('lane', { loop: 'each' })).toEqual({ rounds: 5, words: {} });
    }, 60_000);
  });

  it('answers 404 for a loop or a run that is not there, and refuses what it can not read', async () => {
    await run('small', [loop('each', '["a"]'), code('use', 'return 1;')], chain(['each', 'use']));
    await ask('small', { loop: 'use' }).expect(404);
    await ask('small', { loop: 'none#0/each' }).expect(404);
    await ask('no-such-run', { loop: 'each' }).expect(404);
    for (const body of [
      {},
      { loop: 'each', rounds: [-1] },
      { loop: 'each', rounds: ['0'] },
      { loop: 'each', rounds: Array.from({ length: 101 }, (_, i) => i) },
      { loop: 'each', text: '' },
    ]) {
      await ask('small', body).expect(400);
    }
  });
});

import { SequencedDurableStep } from '../dbos/sequenced-durable-step';
import { SimExecution, SimWorkflow, VirtualClock, simOps } from '../dbos/sim-dbos.testkit';
import type { ManagedIntegrationProvider } from '../providers/managed-integration-provider';
import {
  CHARS_PER_CONDITION,
  ConditionBudget,
  conditionsTooLarge,
  RUN_CONDITION_CHARS,
  RunConditions,
} from './condition-budget';
import type { CompareOp, Condition } from './condition';
import { evaluateCondition, routedPort } from './conditions';
import { DagInterpreter } from './dag-interpreter';
import type { DagNode, DagPlan, Guard } from './dag-plan';
import { DEFAULT_STEP_OUTPUT_MAX_BYTES } from './step-output-cap';

const REFUSED = { status: 422, details: { code: 'run_conditions_too_large' } };
const text = (length: number): string => 'x'.repeat(length);
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

describe('what a condition counts against its run', () => {
  const scope = {
    a: {
      t: text(1_000),
      short: text(200),
      long: text(201),
      digits: '1'.repeat(500),
      o: { id: 1, name: 'é' },
      p: { id: 2 },
      wide: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i])),
      numbers: Array.from({ length: 300 }, (_, i) => i),
      texts: [text(40), text(90), 'x'],
      objects: [{ id: 1 }, { id: 2 }, 'x', { id: 3 }],
    },
  };
  const counted = (condition: Condition, run = new RunConditions()): number => {
    const before = run.left;
    evaluateCondition(condition, scope, undefined, new ConditionBudget(run));
    return before - run.left;
  };
  const { o, p, objects } = scope.a;
  // Spaces around a reference leave its value as it is, and make its text longer than the least a condition counts.
  const padded = (operand: unknown): unknown => (typeof operand === 'string' ? operand.padEnd(60) : operand);
  const written = (operand: unknown): number =>
    [operand].flat().reduce((sum: number, part) => sum + (typeof part === 'string' ? part.length : 0), 0);

  it.each<[string, unknown, CompareOp, unknown, number]>([
    ['a text that is only asked for', '{{a.t}}', 'truthy', undefined, 1],
    ['ten for each key of an object', '{{a.wide}}', 'falsy', undefined, 1 + 50 * 10],
    ['a tenth of the shorter of two texts', '{{a.t}}', 'eq', '{{a.short}}', 1 + 20],
    ['all of a text read as a number', '{{a.digits}}', 'gt', '{{a.p.id}}', 1 + 500 + 1],
    ['a tenth of a text searched for 200 characters', '{{a.t}}', 'contains', '{{a.short}}', 1 + 100],
    ['all of both when the text looked for is longer', '{{a.t}}', 'contains', '{{a.long}}', 1_201],
    ['one for each item looked at', '{{a.numbers}}', 'contains', '{{a.t}}', 300],
    ['items up to the one found', '{{a.numbers}}', 'contains', '{{a.p.id}}', 3],
    ['a tenth of each text compared', '{{a.texts}}', 'contains', '{{a.short}}', 5 + 10 + 1],
    ['both printed objects, in bytes', '{{a.o}}', 'ne', '{{a.p}}', 1 + bytes(o) + bytes(p)],
    [
      'each printed item, and the wanted one once',
      '{{a.objects}}',
      'contains',
      '{{a.o}}',
      4 + bytes(objects[0]) + bytes(objects[1]) + bytes(objects[3]) + bytes(o),
    ],
    ['a tenth of each piece joined', '{{a.t}}{{a.short}}', 'truthy', undefined, 101 + 21 + 1],
    [
      'an object printed into a text',
      'is {{a.o}}',
      'truthy',
      undefined,
      bytes(o) + 1 + Math.floor(JSON.stringify(o).length / 10) + 1,
    ],
    ['a list written out in the condition', ['{{a.t}}', 7], 'truthy', undefined, bytes([scope.a.t, 7]) + 1],
  ])('%s, and its own text', (_name, left, op, right, compared) => {
    const condition = { left: padded(left), op, right };
    expect(counted(condition)).toBe(written(condition.left) + written(right) + compared);
  });

  it('its own text counts in full where it may hold a reference, else a tenth', () => {
    const truthy = (left: unknown): number => counted({ left, op: 'truthy' });
    expect(truthy(text(1_000))).toBe(1 + 100 + 1);
    expect(truthy(`${text(1_000)}{{`)).toBe(1_002 + 1);
    expect(truthy(`${text(1_000)}{{$auth.token}}`)).toBe(1_015 + 1);
  });

  it('at least 25, which cover what it reads up to there', () => {
    expect(counted({ left: null, op: 'truthy' })).toBe(CHARS_PER_CONDITION);
    const equal = (length: number): number =>
      counted({ left: '{{a.p.id}}'.padEnd(length), op: 'eq', right: 3 });
    // The number and the comparison are one more each.
    expect([equal(10), equal(23), equal(24), equal(200)]).toEqual([25, 25, 26, 202]);
    // What one condition leaves of its 25 is no help to the next.
    const run = new RunConditions();
    const budget = new ConditionBudget(run);
    for (const length of [10, 200]) {
      evaluateCondition({ left: '{{a.p.id}}'.padEnd(length), op: 'eq', right: 3 }, scope, undefined, budget);
    }
    expect(RUN_CONDITION_CHARS - run.left).toBe(25 + 202);
  });

  it('its own text before a reference in it is followed', () => {
    let followed = false;
    const seen = {
      get a(): string {
        followed = true;
        return 'x';
      },
    };
    const condition: Condition = { left: '{{a}}'.repeat(100), op: 'truthy' };
    const judge = (left: number) =>
      evaluateCondition(condition, seen, undefined, new ConditionBudget(new RunConditions(left)));
    expect(() => judge(499)).toThrow(conditionsTooLarge());
    expect(followed).toBe(false);
    expect(judge(1_000)).toBe(true);
    expect(followed).toBe(true);
  });

  it('a row through a switch of ten short cases, so that 250,000 rows take at most two thirds of a run', () => {
    const run = new RunConditions();
    const cases = Array.from({ length: 10 }, (_, i) => ({
      condition: { left: '{{item.status}}', op: 'eq' as const, right: `status ${i}` },
    }));
    const row = { item: { status: 'none' } };
    expect(routedPort({ kind: 'switch', cases }, row, undefined, new ConditionBudget(run))).toBe(10);
    expect(250_000 * (RUN_CONDITION_CHARS - run.left)).toBeLessThanOrEqual((RUN_CONDITION_CHARS * 2) / 3);
  });

  it('a list written out in the condition may hold what JSON cannot', () => {
    const holds = { left: ['{{a.big}}', 1], op: 'contains' as const, right: '{{a.big}}' };
    expect(evaluateCondition(holds, { a: { big: 10n } }, undefined, new ConditionBudget())).toBe(true);
  });

  it('counts the same each time it is asked, however often and over a copy of the data', () => {
    const run = new RunConditions();
    const conditions: Condition[] = [
      { left: '{{a.objects}}', op: 'contains', right: '{{a.o}}' },
      { left: '{{a.numbers}}', op: 'contains', right: 'x' },
      { left: 'is {{a.wide}}', op: 'contains', right: 'x' },
    ];
    for (const condition of conditions) {
      const first = counted(condition, run);
      expect([counted(condition, run), counted(condition, run)]).toEqual([first, first]);
      const copied = new RunConditions();
      evaluateCondition(condition, structuredClone(scope), undefined, new ConditionBudget(copied));
      expect(RUN_CONDITION_CHARS - copied.left).toBe(first);
    }
  });

  it('measures an object once a run, and prints it each time', () => {
    let reads = 0;
    const seen = {
      get t(): string {
        reads += 1;
        return 'x';
      },
    };
    const run = new RunConditions();
    const reading = (): number => {
      reads = 0;
      new ConditionBudget(run).print(seen);
      return reads;
    };
    expect([reading(), reading(), reading()]).toEqual([2, 1, 1]);
  });

  it('refuses before the work, once what is left does not cover it', () => {
    let read = false;
    const big = {
      t: text(500),
      get last(): string {
        read = true;
        return 'x';
      },
    };
    const run = new RunConditions(400);
    expect(() => new ConditionBudget(run).print(big)).toThrow(conditionsTooLarge());
    expect(read).toBe(false);

    const known = { t: text(300) };
    new ConditionBudget(run).print(known);
    const print = jest.spyOn(JSON, 'stringify');
    try {
      expect(() => new ConditionBudget(run).print(known)).toThrow(conditionsTooLarge());
      expect(print).not.toHaveBeenCalled();
    } finally {
      print.mockRestore();
    }
  });

  it('takes exactly what is left and refuses one more, and an input too large for its step keeps its own message', () => {
    const wants: Condition = { left: '{{a.t}}', op: 'contains', right: '{{a.long}}' };
    const over = (left: number, outputMax?: number, condition = wants) => {
      evaluateCondition(
        condition,
        scope,
        undefined,
        new ConditionBudget(new RunConditions(left), outputMax, 'if "c"'),
      );
    };
    const most = written(wants.left) + written(wants.right) + 1_201;
    expect(() => over(most)).not.toThrow();
    expect(() => over(most - 1)).toThrow(
      'if "c": the conditions of this run compare too much data in all, loop rounds included: more than 100 million characters. Compare a smaller field, or fewer items.',
    );
    const small: Condition = { left: '{{a.o}}', op: 'eq', right: '{{a.p}}' };
    const both = written(small.left) + written(small.right) + 1 + bytes(o) + bytes(p);
    expect(() => over(both, undefined, small)).not.toThrow();
    expect(() => over(both - 1, undefined, small)).toThrow(conditionsTooLarge('if "c"'));
    expect(() => over(10_000, 100, { ...wants, left: 'is {{a.t}}' })).toThrow(/^if "c": this step's input/);
    expect(() => over(10_000, 100, { ...wants, left: 'is {{a.wide}}' })).toThrow(
      /^if "c": this step's input/,
    );
  });

  it('all cases of a switch count, up to the one that holds', () => {
    const run = new RunConditions();
    const cases = ['no', 'xx', 'never'].map((right) => ({
      condition: { left: '{{a.t}}', op: 'contains' as const, right },
    }));
    expect(routedPort({ kind: 'switch', cases }, scope, undefined, new ConditionBudget(run))).toBe(1);
    expect(RUN_CONDITION_CHARS - run.left).toBe(2 * ('{{a.t}}'.length + 1 + 101));
  });
});

describe('all conditions of one run', () => {
  // Each prints two records of 1.5 MB: 33 fit in a run and the 34th does not.
  const [one, two] = [1, 2].map((id) => ({ id, text: text(1_500_000) }));
  const costly: Condition = { left: '{{trigger.one}}', op: 'ne', right: '{{trigger.two}}' };
  const items = Array.from({ length: 40 }, (_, i) => i);
  const guard = (source: string, port = 0): Guard => ({ source, port });
  const action = (id: string, ...guards: Guard[]): DagNode => ({
    kind: 'action',
    id,
    actionId: `act.${id}`,
    props: {},
    guards,
  });
  const check = (id: string, condition: Condition, ...guards: Guard[]): DagNode => ({
    kind: 'if',
    id,
    condition,
    guards,
  });
  const plan = (...nodes: DagNode[]): DagPlan => ({ id: 'dag', nodes });
  const each = (body: DagNode): DagNode => ({
    kind: 'forEach',
    id: 'each',
    items: '{{trigger.items}}',
    itemVar: 'item',
    body: plan(body),
    guards: [],
  });

  function engine(
    outputMax?: number,
    answer: (actionId: string) => Promise<unknown> = () => Promise.resolve('ok'),
  ) {
    const calls: string[] = [];
    const provider: ManagedIntegrationProvider = {
      key: 'rec',
      runAction: async ({ actionId }) => {
        calls.push(actionId);
        return { output: await answer(actionId) };
      },
      enableTrigger: () => Promise.resolve(),
      pollTrigger: () => Promise.resolve({ events: [], more: false }),
      disableTrigger: () => Promise.resolve(),
    };
    const interpreter = new DagInterpreter(
      provider,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      outputMax,
    );
    const run = (dag: DagPlan, count = 40) =>
      interpreter.run(dag, {
        externalUserId: 'u',
        initialScope: { trigger: { one, two, items: items.slice(0, count) } },
      });
    return { calls, interpreter, run };
  }

  it('share one count over loop rounds, and the next run starts its own', async () => {
    const { run } = engine();
    const looped = plan(each(check('c', costly)));
    await expect(run(looped, 33)).resolves.toBeDefined();
    await expect(run(looped, 33)).resolves.toBeDefined();
    await expect(run(looped, 34)).rejects.toMatchObject({
      ...REFUSED,
      message: expect.stringMatching(/^if "c": the conditions of this run/) as string,
    });
  });

  it('share it between Ifs, a switch, while rounds and parallel branches', async () => {
    const { calls, run } = engine();
    const ten = Array.from({ length: 10 }, () => ({ condition: { ...costly, op: 'eq' as const } }));
    const pick = { kind: 'switch', id: 'pick', cases: ten, guards: [] } as DagNode;
    const branches = {
      kind: 'parallel',
      id: 'both',
      branches: [plan({ ...pick, id: 'left' }), plan({ ...pick, id: 'right' })],
      guards: [guard('pick', 10)],
    } as DagNode;
    const again = (rounds: number): DagNode => ({
      kind: 'while',
      id: 'again',
      maxIterations: rounds,
      condition: { left: 'x', op: 'eq', right: 'x' },
      body: plan(check('inside', costly)),
      guards: [guard('both')],
    });
    const last = action('last', guard('again'));
    await expect(run(plan(pick, branches, again(3), last))).resolves.toBeDefined();
    expect(calls).toEqual(['act.last']);
    await expect(run(plan(pick, branches, again(4), last))).rejects.toMatchObject(REFUSED);
    expect(calls).toEqual(['act.last']);
  });

  it('a while loop’s own condition counts, named', async () => {
    const again = (rounds: number): DagNode => ({
      kind: 'while',
      id: 'again',
      maxIterations: rounds,
      condition: costly,
      body: plan(action('inside')),
      guards: [],
    });
    const { run } = engine();
    await expect(run(plan(again(33)))).resolves.toBeDefined();
    await expect(run(plan(again(34)))).rejects.toMatchObject({
      ...REFUSED,
      message: expect.stringMatching(/^while "again": the conditions/) as string,
    });
  });

  it('are not counted where STEP_OUTPUT_MAX_BYTES is 0', async () => {
    await expect(engine(0).run(plan(each(check('c', costly))))).resolves.toBeDefined();
    await expect(engine(DEFAULT_STEP_OUTPUT_MAX_BYTES).run(plan(each(check('c', costly))))).rejects.toThrow();
  });

  it('are counted apart for a workflow it calls, whose refusal is not repeated by Retry on failure', async () => {
    const { interpreter, run } = engine();
    let called = 0;
    interpreter.setSubWorkflowRunner({
      run: () => {
        called += 1;
        return run(plan(each(check('c', costly))), called === 1 ? 33 : 34);
      },
    });
    const call = (id: string, ...guards: Guard[]): DagNode =>
      ({
        kind: 'callWorkflow',
        id,
        workflowId: 'w',
        input: {},
        retry: { maxAttempts: 3, backoffMs: 0 },
        guards,
      }) as DagNode;
    await expect(run(plan(each(check('c', costly)), call('one', guard('each'))), 33)).resolves.toBeDefined();
    await expect(run(plan(call('two')))).rejects.toMatchObject(REFUSED);
    expect(called).toBe(2);
  });

  it('an honest loop is far below it: 1,000 orders, each looked up in a catalogue text of 150 KB', async () => {
    const { calls, interpreter } = engine();
    const catalogue = Array.from({ length: 10_000 }, (_, i) => `SKU-${i} thing`)
      .join('\n')
      .slice(0, 150_000);
    const orders = Array.from({ length: 1_000 }, (_, i) => ({ sku: `SKU-${i}` }));
    const found = { left: '{{trigger.catalogue}}', op: 'contains' as const, right: '{{item.sku}}' };
    const body = plan(check('c', found), action('order', guard('c')));
    const node = {
      kind: 'forEach',
      id: 'each',
      items: '{{trigger.orders}}',
      itemVar: 'item',
      body,
      guards: [],
    };
    await interpreter.run(plan(node as DagNode), {
      externalUserId: 'u',
      initialScope: { trigger: { catalogue, orders } },
    });
    expect(calls).toHaveLength(1_000);
  });

  // Each switch counts 40 million, by two records of 2 MB or by 4 MB of its own text in each of ten cases: two of the
  // three fit, so the last to be reached is refused.
  it.each([
    ['data', 2_000_000, (lane: string) => `{{${lane}}}`],
    ['own text', 1, (lane: string) => `${text(4_000_000)}{{${lane}.id}}`],
  ])(
    'are refused in the same place for their %s when a stopped run is replayed, whatever order parallel steps now settle in',
    async (_what, size, leftOf) => {
      const record = (id: number) => ({ id, text: text(size) });
      const lanes = ['a', 'b', 'c'];
      const casesOf = (lane: string) =>
        Array.from({ length: 10 }, () => ({
          condition: { left: leftOf(lane), op: 'eq' as const, right: '{{trigger.record}}' },
        }));
      const dag = plan(
        action('slow'),
        ...lanes.map((id) => action(id)),
        ...lanes.map((id): DagNode => ({
          kind: 'switch',
          id: `pick-${id}`,
          cases: casesOf(id),
          guards: [guard(id)],
        })),
        ...lanes.map((id) => action(`after-${id}`, guard(`pick-${id}`, 10))),
      );
      const start = (
        clock: VirtualClock,
        wf: SimWorkflow,
        takes: Record<string, number>,
        latency: () => number,
      ) => {
        const { calls, interpreter } = engine(undefined, async (actionId) => {
          const id = actionId.slice('act.'.length);
          await clock.sleep(takes[id] ?? 1);
          return lanes.includes(id) ? record(lanes.indexOf(id) + 1) : 'ok';
        });
        const execution = new SimExecution(wf, latency);
        const state: { calls: string[]; error?: Error; settled: boolean } = { calls, settled: false };
        interpreter
          .run(dag, {
            externalUserId: 'u',
            durable: new SequencedDurableStep(simOps(execution, clock)),
            initialScope: { trigger: { record: record(0) } },
          })
          .then(
            () => (state.settled = true),
            (error: Error) => Object.assign(state, { error, settled: true }),
          );
        return { execution, state };
      };

      const refusedAt = new Set<string>();
      for (const order of [
        ['a', 'b', 'c'],
        ['c', 'a', 'b'],
        ['b', 'c', 'a'],
      ]) {
        const clock = new VirtualClock();
        const wf = new SimWorkflow('run', clock);
        const last = order[2]!;
        const takes = { slow: 5_000, [order[0]!]: 100, [order[1]!]: 200, [last]: 300 };
        const first = start(clock, wf, takes, () => 1);
        let replay: ReturnType<typeof start> | undefined;
        // By now two switches went their way and the third was refused; the run still waits for the slow step.
        clock.at(1_000, () => {
          first.execution.crash();
          let lookup = 0;
          // Records now come back in the opposite order.
          replay = start(clock, wf, { slow: 10 }, () => 50 - (lookup++ % 5) * 10);
        });
        await clock.drive(() => replay?.state.settled === true);
        expect(first.state.calls.filter((id) => id.startsWith('act.after')).sort()).toEqual(
          order
            .slice(0, 2)
            .map((id) => `act.after-${id}`)
            .sort(),
        );
        expect(replay!.state.error).toMatchObject({
          ...REFUSED,
          message: conditionsTooLarge(`switch "pick-${last}"`).message,
        });
        expect(replay!.state.calls).toEqual(['act.slow']);
        expect(wf.stats.loud).toBe(0);
        refusedAt.add(last);
      }
      expect(refusedAt.size).toBe(3);
    },
  );
});

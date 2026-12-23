import { type DagPlan, scopeStart } from './dag-plan';
import { calledPlanRefusal, MAX_PLAN_BYTES, MAX_PLAN_STEPS, OF_A_CALLED_RUN, planRefusal } from './plan-size';
import { isDataRefusal, jsonBytesExceed, startHeldBytes } from './stored-data';

const sentence = (most: string): string =>
  `This workflow is too large to run: its steps and the error paths they share come to more than ${most}. Let fewer steps share a long error path, or split the workflow.`;

const say = (id: string, text = 'x', onErrorBranch?: DagPlan): DagPlan['nodes'][number] => ({
  kind: 'action',
  id,
  actionId: 'text.concat',
  props: { texts: [text], separator: '' },
  guards: [],
  ...(onErrorBranch ? { onErrorBranch } : {}),
});
const steps = (count: number, id: string, text?: string, lane?: DagPlan): DagPlan => ({
  id,
  nodes: Array.from({ length: count }, (_, i) => say(`${id}${i}`, text, lane)),
});
/** `sharing` steps that each lead into one error path of `path` steps. */
const sharedPath = (sharing: number, path: number, text?: string): DagPlan =>
  steps(sharing, 'a', undefined, steps(path, 'b', text));

describe('planRefusal', () => {
  it.each([
    ['a large workflow of plain steps', steps(1_000, 'a', 'x'.repeat(1_000))],
    ['300 steps that share an error path of 10', sharedPath(300, 10, 'x'.repeat(400))],
    ['exactly the most steps', sharedPath(100, 99)],
  ])('lets %s run', (_what, plan) => {
    expect(planRefusal(plan)).toBeNull();
  });

  it("gives the start of a scope, which nobody drew, none of a workflow's room", () => {
    const joined = { ...say('last'), guards: [{ source: 'a0', port: 0 }] };
    const started: DagPlan = {
      id: 'plan',
      nodes: [scopeStart(), { ...joined, guards: [...joined.guards, { source: scopeStart().id, port: 0 }] }],
    };
    const many = sharedPath(100, 98);
    for (const node of many.nodes)
      Object.assign(node, {
        onErrorBranch: { ...started, nodes: [...started.nodes, ...steps(98, 'b').nodes] },
      });
    expect(planRefusal(many)).toBeNull();
    const bytes = (plan: DagPlan) => Buffer.byteLength(JSON.stringify(plan));
    const inMain = (nodes: DagPlan['nodes']): DagPlan => ({ id: 'plan', nodes });
    const onError = (nodes: DagPlan['nodes']): DagPlan => inMain([say('look', '', { id: 'path', nodes })]);
    for (const drawn of [inMain, onError]) {
      const fill = MAX_PLAN_BYTES - bytes(drawn([say('a0', ''), joined]));
      const full = (nodes: DagPlan['nodes']) => drawn([say('a0', 'x'.repeat(fill)), ...nodes]);
      expect(bytes(full([joined]))).toBe(MAX_PLAN_BYTES);
      expect(planRefusal(full([joined]))).toBeNull();
      expect(planRefusal(full(started.nodes))).toBeNull();
      expect(planRefusal(full([joined, say('one_more')]))?.message).toBe(sentence('4 MB'));
    }
  });

  it('counts an error path once for each step that shares it', () => {
    expect(100 * (1 + 99)).toBe(MAX_PLAN_STEPS);
    const refusal = planRefusal({ id: 'plan', nodes: [...sharedPath(100, 99).nodes, say('one_more')] });
    expect(refusal).toMatchObject({
      message: sentence('10,000 steps'),
      status: 400,
      details: { code: 'plan_too_large' },
    });
    expect(isDataRefusal(refusal)).toBe(true);
  });

  it('counts the steps of loops and branches too', () => {
    const body = steps(MAX_PLAN_STEPS, 's');
    const inside: DagPlan['nodes'][number][] = [
      { kind: 'forEach', id: 'each', items: '{{trigger.rows}}', itemVar: 'item', body, guards: [] },
      { kind: 'while', id: 'again', condition: {} as never, maxIterations: 2, body, guards: [] },
      { kind: 'parallel', id: 'both', branches: [body], guards: [] },
    ];
    for (const node of inside) {
      expect(planRefusal({ id: 'plan', nodes: [node] })?.message).toBe(sentence('10,000 steps'));
    }
  });

  it('counts the bytes a run would store, each copy its own', () => {
    const plan = sharedPath(200, 1, 'x'.repeat(25_000));
    expect(jsonBytesExceed(plan.nodes[0], MAX_PLAN_BYTES / 100)).toBe(false);
    expect(planRefusal(plan)).toMatchObject({
      message: sentence('4 MB'),
      details: { code: 'plan_too_large' },
    });
  });

  it('refuses loops and error paths thousands deep as nested too deeply', () => {
    let loops = steps(1, 'a');
    let paths = steps(1, 'a');
    for (let depth = 0; depth < 5_000; depth++) {
      const start = { id: `s${depth}`, guards: [{ source: scopeStart().id, port: 0 }] };
      loops = {
        id: 'body',
        nodes: [
          scopeStart(),
          { kind: 'forEach', items: '{{trigger.rows}}', itemVar: 'item', body: loops, ...start },
        ],
      };
      paths = { id: 'path', nodes: [scopeStart(), { ...say('s', 'x', paths), ...start }] };
    }
    for (const plan of [loops, paths])
      expect(planRefusal(plan)).toMatchObject({ status: 400, details: { code: 'data_too_deep' } });
  });

  it('judges a plan once, and what it holds comes to the same as counted anew', () => {
    const plan = sharedPath(100, 60, 'é'.repeat(40));
    let read = 0;
    const [first] = plan.nodes;
    Object.defineProperty(plan.nodes, 0, { enumerable: true, get: () => (read++, first) });
    expect(planRefusal(plan)).toBeNull();
    const once = read;
    expect([planRefusal(plan), jsonBytesExceed(plan, MAX_PLAN_BYTES)]).toEqual([null, false]);
    const held = startHeldBytes({ plan }, true);
    expect(read).toBe(once);
    expect(held).toBe(startHeldBytes({ plan: structuredClone(plan) }, true));
    expect(jsonBytesExceed(plan, Buffer.byteLength(JSON.stringify(plan)) - 1)).toBe(true);
  });

  it('refuses a plan its compile gave up, whatever is left of it', () => {
    const plan = { id: 'plan', nodes: [], tooLarge: '10,000 steps' };
    expect(planRefusal(plan)).toMatchObject({
      message: sentence('10,000 steps'),
      details: { code: 'plan_too_large' },
    });
  });

  it('refuses a plan of many large copies', () => {
    const plan = sharedPath(900, 1, 'x'.repeat(1_000_000));
    expect(planRefusal(plan)?.message).toBe(sentence('4 MB'));
  });
});

describe('calledPlanRefusal', () => {
  it('lets a workflow be called that is too large to be started, up to a maximum of its own', () => {
    const most = sharedPath(500, 99);
    expect(500 * (1 + 99)).toBe(OF_A_CALLED_RUN.steps);
    expect([planRefusal(most)?.message, calledPlanRefusal(most)]).toEqual([sentence('10,000 steps'), null]);
    const over = { id: 'plan', nodes: [...sharedPath(500, 99).nodes, say('one_more')] };
    expect(calledPlanRefusal(over)?.message).toBe(sentence('50,000 steps'));
  });

  it('counts the bytes of its copies too', () => {
    const text = 'x'.repeat(100_000);
    const fits = sharedPath(200, 1, text);
    expect([planRefusal(fits)?.message, calledPlanRefusal(fits)]).toEqual([sentence('4 MB'), null]);
    expect(calledPlanRefusal(sharedPath(210, 1, text))?.message).toBe(sentence('20 MB'));
  });

  it('refuses a plan its compile gave up', () => {
    const left = { id: 'plan', nodes: [], tooLarge: '50,000 steps' };
    expect(calledPlanRefusal(left)?.message).toBe(sentence('50,000 steps'));
  });
});

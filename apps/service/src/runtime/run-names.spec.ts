import { compileForRun } from '../compiler/compile-for-run';
import { emptySettings, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import type { ManagedIntegrationProvider } from '../providers/managed-integration-provider';
import { DagInterpreter } from './dag-interpreter';
import {
  clashMessage,
  heldVariables,
  nameClashes,
  namesFilledInBy,
  neverFinishes,
  takesVariables,
  withVariables,
} from './run-names';

/** What is said about a clash is held against what the compiler and the interpreter do with the same document. */

const TRIGGER = { rows: ['a', 'b'], yes: true, from: 'the trigger' };

/** Echoes each action's fields; one named `broken` fails. */
const provider: ManagedIntegrationProvider = {
  key: 'echo',
  runAction: ({ actionId, props }) =>
    actionId.includes('broken')
      ? Promise.reject(new Error('it broke'))
      : Promise.resolve({ output: { of: 'step', ...props } }),
  enableTrigger: () => Promise.resolve(),
  pollTrigger: () => Promise.resolve({ events: [], more: false }),
  disableTrigger: () => Promise.resolve(),
};

function node(id: string, node_type: string, parameters: Record<string, unknown> = {}): IRNode {
  return { id, name: id, node_type, type_version: 1, parameters, position: { x: 0, y: 0 }, metadata: {} };
}
const start = node('start', 'orchestr:trigger');
const step = (id: string, parameters: Record<string, unknown> = {}) => node(id, 'app.act', parameters);
const broken = (id: string) => node(id, 'app.broken');
const reads = (id: string, reference: string) => step(id, { read: reference });
const gate = (id: string, right: boolean) =>
  node(id, 'orchestr:if', { left: '{{trigger.yes}}', op: 'eq', right });
const items = (id: string, item_var?: string) =>
  node(id, 'orchestr:loop', { items: '{{trigger.rows}}', ...(item_var ? { item_var } : {}) });
const again = (id: string) =>
  node(id, 'orchestr:loop', {
    mode: 'while',
    condition: { left: '{{loopRound}}', op: 'lt', right: 1 },
    max_iterations: 3,
  });

/** `a>b` is a connection, `a>b:1` one from output 1, `a>b:error` one on the error output, `a>b:tool` binds a tool. */
function wire(text: string): IREdge {
  const [source = '', rest = ''] = text.split('>');
  const [target = '', port = '0'] = rest.split(':');
  const named = port === 'error' || port === 'tool';
  return {
    id: text,
    source_node_id: source,
    source_port: named ? 0 : Number(port),
    target_node_id: target,
    target_port: 0,
    port_type: named ? port : 'main',
  };
}

const planOf = (nodes: IRNode[], wires: string) => {
  const edges = wires.split(' ').filter(Boolean).map(wire);
  const ir: WorkflowIR = {
    version: '1',
    name: 'names',
    description: '',
    nodes,
    edges,
    settings: emptySettings(),
    metadata: {},
  };
  return compileForRun(ir);
};

const run = (plan: ReturnType<typeof planOf>, initialScope: Record<string, unknown> = { trigger: TRIGGER }) =>
  new DagInterpreter(provider).run(plan, { externalUserId: 'u', initialScope });

describe('the names a run fills in itself', () => {
  describe.each([
    ['a loop over items', items('each'), { item: 'fails', itemIndex: 'fails' }],
    ['a loop that names its item', items('each', 'row'), { row: 'fails', rowIndex: 'fails' }],
    ['a while loop', again('each'), { loopRound: 'fails', loopPrev: 'fails' }],
  ])('inside %s', (_, loop, expected: Record<string, string>) => {
    it.each(['trigger', 'item', 'itemIndex', 'row', 'rowIndex', 'loopRound', 'loopPrev', 'plain'])(
      'a step called %s fails exactly where that is said of it',
      async (id) => {
        const plan = planOf([start, loop, step(id)], `start>each each>${id}`);
        const effects = nameClashes(plan).map(({ effect }) => effect);
        const wanted = { trigger: 'fails', ...expected }[id];
        expect(effects).toEqual(wanted ? [wanted] : []);
        if (wanted) await expect(run(plan)).rejects.toThrow(`"${id}"`);
        else await expect(run(plan)).resolves.toMatchObject({ planId: plan.id });
      },
    );
  });

  it("an outer loop's names count inside an inner one, and are not said to hide its own", async () => {
    const nested = planOf(
      [start, items('outer'), items('inner', 'row'), step('item')],
      'start>outer outer>inner inner>item',
    );
    expect(nameClashes(nested)).toEqual([{ id: 'item', by: 'outer', effect: 'fails' }]);
    await expect(run(nested)).rejects.toThrow('"item"');

    const alike = planOf(
      [start, items('outer'), items('inner'), step('a')],
      'start>outer outer>inner inner>a',
    );
    expect(nameClashes(alike)).toEqual([]);
  });

  it('a step before a loop is hidden from the steps in it by a name of the loop, and read by the ones after it', async () => {
    const plan = planOf(
      [start, step('item'), items('each'), reads('in', '{{item}}'), reads('after', '{{item.of}}')],
      'start>item item>each each>in each>after:1',
    );
    expect(nameClashes(plan)).toEqual([{ id: 'item', by: 'each', effect: 'hidden' }]);
    const { outputs } = await run(plan);
    expect(outputs.each).toEqual([{ in: { of: 'step', read: 'a' } }, { in: { of: 'step', read: 'b' } }]);
    expect(outputs.after).toEqual({ of: 'step', read: 'step' });
  });

  it.each([
    ['after the loop', [items('each'), step('a'), step('item')], 'start>each each>a each>item:1'],
    ['beside the loop', [step('item'), items('each'), step('a')], 'start>item start>each each>a'],
    ['before a while loop', [step('item'), again('each'), step('a')], 'start>item item>each each>a'],
    ['an If before the loop', [gate('item', true), items('each'), step('a')], 'start>item item>each each>a'],
  ])('a step called item is not hidden: %s', (_, nodes, wires) => {
    expect(nameClashes(planOf([start, ...nodes], wires))).toEqual([]);
  });

  it('a step before the step whose error output holds the loop is hidden too', () => {
    const plan = planOf(
      [start, step('item'), step('b'), items('each'), step('a')],
      'start>item item>b b>each:error each>a',
    );
    expect(nameClashes(plan)).toEqual([{ id: 'item', by: 'each', effect: 'hidden' }]);
  });

  it("a loop called trigger replaces the trigger's data, and so does an If on a way not taken", async () => {
    const loop = planOf(
      [start, items('trigger'), step('a'), reads('after', '{{trigger.from}}')],
      'start>trigger trigger>a trigger>after:1',
    );
    expect(nameClashes(loop)).toEqual([{ id: 'trigger', by: null, effect: 'replaces' }]);
    expect((await run(loop)).outputs.after).toEqual({ of: 'step' });

    const skipped = planOf(
      [start, gate('way', false), gate('trigger', true), reads('after', '{{trigger.from}}')],
      'start>way way>trigger way>after:1 trigger>after',
    );
    expect(nameClashes(skipped)).toEqual([{ id: 'trigger', by: null, effect: 'replaces' }]);
    expect((await run(skipped)).outputs.after).toEqual({ of: 'step' });
  });

  it('the trigger itself may be called anything', () => {
    for (const id of ['trigger', 'item']) {
      const own = node(id, 'orchestr:trigger');
      expect(nameClashes(planOf([own, items('each'), step('a')], `${id}>each each>a`))).toEqual([]);
    }
  });

  it("a document's loop fills in the names its mode does", () => {
    expect(namesFilledInBy(items('each'))).toEqual(['item', 'itemIndex']);
    expect(namesFilledInBy(items('each', ' row '))).toEqual(['row', 'rowIndex']);
    expect(namesFilledInBy(again('each'))).toEqual(['loopRound', 'loopPrev']);
    expect(namesFilledInBy(step('a', { item_var: 'row' }))).toEqual([]);
  });
});

describe('a step called trigger that every run reaches', () => {
  const T = step('trigger');

  it.each([
    ['first', [T], 'start>trigger'],
    ['after other steps', [step('a'), step('b'), T], 'start>a a>b b>trigger'],
    ['where two ways meet', [step('a'), step('b'), T], 'start>a start>b a>trigger b>trigger'],
    ['after a loop', [items('each'), step('a'), T], 'start>each each>a each>trigger:1'],
    ['on its own way beside an If', [gate('way', true), step('a'), T], 'start>way way>a start>trigger'],
    [
      'from the trigger and from one way of an If',
      [gate('way', false), T],
      'start>way start>trigger way>trigger',
    ],
    ['connected to nothing', [T], ''],
    ['with an error output of its own', [T, step('b')], 'start>trigger trigger>b:error'],
    [
      'after a loop in which an error output handles a failure',
      [items('each'), step('c'), broken('a'), step('b'), T],
      'start>each each>c c>a a>b:error each>trigger:1',
    ],
    [
      'beside a step whose error output handles its failure',
      [broken('a'), step('b'), step('c'), T],
      'start>a a>b:error start>c c>trigger',
    ],
  ])('ends every run its trigger starts: %s', async (_, nodes, wires) => {
    const plan = planOf([start, ...nodes], wires);
    expect(neverFinishes(plan)).toBe(true);
    for (const trigger of [TRIGGER, { rows: [], yes: false }]) {
      await expect(run(plan, { trigger })).rejects.toThrow('"trigger"');
    }
  });

  it.each([
    ['on one way of an If', [gate('way', false), T], 'start>way way>trigger'],
    ['behind a step on one way of an If', [gate('way', false), step('a'), T], 'start>way way>a a>trigger'],
    ['in a loop', [items('each'), T], 'start>each each>trigger'],
    ['on an error output', [step('a'), T], 'start>a a>trigger:error'],
    [
      'after a step whose error output handles its failure',
      [broken('a'), step('b'), T],
      'start>a a>b:error a>trigger',
    ],
    [
      'after such a step and one beside it',
      [broken('a'), step('b'), step('c'), step('d'), T],
      'start>a a>b:error start>c a>d d>trigger c>trigger',
    ],
    [
      'after a loop with a step in it whose error output ends the run, as it leads back',
      [items('each'), step('c'), broken('a'), step('b'), T],
      'start>each each>c c>a a>b:error b>a each>trigger:1',
    ],
  ])('is passed by in some run: %s', async (where, nodes, wires) => {
    const plan = planOf([start, ...nodes], wires);
    expect(neverFinishes(plan)).toBe(false);
    const passing = { rows: where.startsWith('after a loop') ? ['a'] : [], yes: true };
    await expect(run(plan, { trigger: passing })).resolves.toMatchObject({ planId: plan.id });
    expect(nameClashes(plan)).toEqual([{ id: 'trigger', by: null, effect: 'fails' }]);
  });

  it('an If or a loop of that name ends no run', () => {
    expect(neverFinishes(planOf([start, gate('trigger', true)], 'start>trigger'))).toBe(false);
    expect(neverFinishes(planOf([start, items('trigger'), step('a')], 'start>trigger trigger>a'))).toBe(
      false,
    );
  });
});

it('a run that fails at such a step says why in the words of the warning', async () => {
  const wait = node('trigger', 'orchestr:wait_for_event', { topic: 'ok', timeout_ms: 5 });
  for (const taken of [step('trigger'), wait]) {
    await expect(run(planOf([start, taken], 'start>trigger'))).rejects.toThrow(
      clashMessage({ id: 'trigger', by: null, effect: 'fails' }, (id) => id),
    );
  }
  await expect(run(planOf([start, items('each'), step('item')], 'start>each each>item'))).rejects.toThrow(
    clashMessage({ id: 'item', by: 'each', effect: 'fails' }, (id) => id),
  );
});

it('two steps that share an id are still named as that', async () => {
  const plan = planOf([start, step('a'), items('each'), step('b')], 'start>a a>each each>b');
  const loop = plan.nodes.find((found) => found.kind === 'forEach')!;
  loop.body.nodes[0]!.id = 'a';
  await expect(run(plan)).rejects.toThrow('Duplicate node id "a" in plan');
});

it('a clash is told by name, with the way out', () => {
  const nameOf = (id: string) => ({ item: 'Fetch it', each: 'Each order' })[id] ?? id;
  const wayOut =
    'Replace it with a copy (copy, paste, connect, delete the old one): a copy gets an id of its own. Then pick its data again in the steps that read it.';
  expect(clashMessage({ id: 'item', by: 'each', effect: 'fails' }, nameOf)).toBe(
    `"Fetch it" can't run, because its id, "item", is a name the loop "Each order" fills in itself. ${wayOut}`,
  );
  expect(clashMessage({ id: 'item', by: null, effect: 'replaces' }, nameOf)).toBe(
    `"Fetch it" has the id "item", the name every run keeps the trigger's data under, so the steps after it may not find what belongs there. ${wayOut}`,
  );
  expect(clashMessage({ id: 'item', by: 'each', effect: 'hidden' }, nameOf)).toBe(
    `Inside the loop "Each order", {{item}} is what the loop fills in, not the output of "Fetch it", because that step's id is "item" too. ${wayOut}`,
  );
});

describe("whether a called run is given its caller's variables", () => {
  const call = (id: string) => node(id, 'orchestr:call_workflow', { workflow_id: 'other', input: {} });
  const agent = node('ask', 'orchestr:agent', { model: { provider: 'claude', model: 'm' }, max_steps: 2 });

  it.each<[string, IRNode[], string, boolean]>([
    ['calls no workflow', [start, step('a'), items('each'), step('b')], 'start>a a>each each>b', false],
    ['has an agent with an app for a tool', [start, agent, step('a')], 'start>ask ask>a:tool', false],
    ['calls one', [start, call('a')], 'start>a', true],
    ['calls one in a loop', [start, items('each'), call('a')], 'start>each each>a', true],
    ['calls one in an error output', [start, step('a'), call('b')], 'start>a a>b:error', true],
    ['has an agent with one for a tool', [start, agent, call('a')], 'start>ask ask>a:tool', true],
  ])('%s', (_, nodes, wires, given) => {
    expect(takesVariables(planOf(nodes, wires))).toBe(given);
  });

  it('reads one itself', () => {
    const plan = planOf([start, step('a')], 'start>a');
    const uses = [{ name: 'channel', node_id: 'a', node_name: 'a' }];
    expect(takesVariables({ ...plan, vars: uses })).toBe(true);
  });

  it('what a run holds is what it was given, and nothing where it was given none', () => {
    expect(heldVariables(withVariables({ trigger: 1 }, { channel: '#sales' }))).toEqual({
      channel: '#sales',
    });
    expect(heldVariables({ trigger: { channel: '#sales' } })).toEqual({});
  });
});

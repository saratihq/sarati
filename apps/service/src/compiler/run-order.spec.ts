import { type DagPlan, failureOf, isScopeStart } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { seeded } from '../runtime/random-dag-plan.testkit';
import { ScopeRoutes } from '../runtime/scope-routes';
import { isRouter } from '../runtime/terminal-output';
import type { WorkflowIR } from '../ir/models';
import { compileForRun } from './compile-for-run';
import { RunOrder } from './run-order';

type Wire = [source: string, target: string, port?: number, kind?: string];

const typeOf = (id: string): string =>
  ({ s: 'orchestr:webhook', i: 'orchestr:if', l: 'orchestr:loop' })[id[0]!] ?? 'text.concat';

const parametersOf = (id: string): object =>
  ({ i: { left: 'a', op: 'eq', right: 'a' }, l: { items: '["a"]' } })[id[0]!] ?? { texts: ['hi'] };

function drawn(ids: string[], wires: Wire[]): WorkflowIR {
  const node = (id: string) => ({
    ...{ id, name: id, node_type: typeOf(id), type_version: 1, parameters: parametersOf(id) },
    ...{ position: { x: 0, y: 0 }, metadata: {} },
  });
  const edge = ([source, target, port = 0, kind = 'main']: Wire, i: number) => ({
    ...{ id: `w${i}`, source_node_id: source, source_port: port },
    ...{ target_node_id: target, target_port: 0, port_type: kind },
  });
  const ir = {
    version: '1',
    name: 'w',
    nodes: ids.map(node),
    edges: wires.map(edge),
    settings: {},
    metadata: {},
  };
  return ir as unknown as WorkflowIR;
}

/** A drawing of a few steps, each wired from one or two before it by an output it has. */
function randomDrawing(rand: () => number): { ids: string[]; wires: Wire[] } {
  const any = <T>(of: readonly T[]): T => of[Math.floor(rand() * of.length)]!;
  const steps = Array.from(
    { length: 4 + Math.floor(rand() * 4) },
    (_, i) => `${any(['a', 'a', 'i', 'l'])}${i}`,
  );
  const wires = steps.flatMap((target, i): Wire[] => {
    const sources = new Set(
      Array.from({ length: 1 + Math.floor(rand() * 2) }, () => any(['s', ...steps.slice(0, i)])),
    );
    return [...sources].map((source) => {
      if (source[0] === 'i' || source[0] === 'l') return [source, target, any([0, 1])];
      return [source, target, 0, source[0] === 'a' && rand() < 0.3 ? 'error' : 'main'];
    });
  });
  return { ids: ['s', ...steps], wires };
}

/** The steps a run of `plan` does, by where they are in it, when `took` says how each step ends. */
function stepsRun(plan: DagPlan, took: (id: string) => number, path = ''): string[] {
  const routes = new ScopeRoutes();
  const handled = new Set(plan.nodes.flatMap(({ guards }) => guards.map(({ source }) => failureOf(source))));
  return plan.nodes.flatMap((node) => {
    if (!routes.takes(node)) return [];
    if (isRouter(node)) routes.ran(node.id, isScopeStart(node.id) ? 0 : took(node.id));
    else routes.ran(node.id, handled.has(node.id) && took(node.id) === 1 ? 'error' : 'any');
    if (isScopeStart(node.id)) return [];
    return [
      path + node.id,
      ...childPlans(node).flatMap((child) => stepsRun(child, took, `${path}${node.id}/`)),
    ];
  });
}

const planOf = (ids: string[], wires: Wire[]): DagPlan => compileForRun(drawn(ids, wires), 'w');

/** Null for a drawing no version may have, such as a loop's step wired out of the loop. */
function planIfAny(ids: string[], wires: Wire[]): DagPlan | null {
  try {
    return planOf(ids, wires);
  } catch {
    return null;
  }
}

const orderOf = (plan: DagPlan): RunOrder => new RunOrder(plan, new Map());

it('names wires after which a step waits for the other, and every run does the steps it did before', () => {
  const seen = { itself: 0, before: 0, around: 0, 'from what handles a failure too': 0 };
  for (let seed = 1; seed <= 600; seed++) {
    const { ids, wires } = randomDrawing(seeded(seed));
    const plan = planIfAny(ids, wires);
    if (!plan) continue;
    const order = orderOf(plan);
    const pairs = ids.flatMap((id) => ids.map((other) => [id, other] as const));
    for (const [id, other] of pairs) {
      if (id === other || !order.isInFlow(id) || !order.isInFlow(other)) continue;
      const wire = order.before(id).has(other) ? null : order.whereToWire(id, other);
      if (wire === null) continue;
      const { to, onFailure } = wire;
      seen[to === id ? 'itself' : order.loopsAround(id).includes(to) ? 'around' : 'before'] += 1;
      if (onFailure) seen['from what handles a failure too'] += 1;
      const from = [other, ...(onFailure ? [onFailure.from] : [])];
      const drawn = from.map((source): Wire => [source, to, source[0] === 'l' ? 1 : 0]);
      const wired = planOf(ids, [...wires, ...drawn]);
      const about = `seed ${seed}: ${JSON.stringify(wires)}, ${id} uses ${other}, wired from ${from.join()} to ${to}`;
      const changed = Array.from({ length: 2 ** ids.length }, (_, ways) => ways).filter((ways) => {
        const took = (step: string): number => (ways >> ids.indexOf(step)) & 1;
        return stepsRun(wired, took).sort().join() !== stepsRun(plan, took).sort().join();
      });
      expect([about, orderOf(wired).before(id).has(other), changed]).toEqual([about, true, []]);
    }
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(10);
});

it('names no wire where a run can go more ways than it looks through', () => {
  const wireWith = (ifs: number) => {
    const before = Array.from({ length: ifs }, (_, i) => `i${i}`);
    const wires = before.flatMap((id): Wire[] => [
      ['s', id],
      [id, 'user'],
    ]);
    const order = new RunOrder(
      planOf(
        ['s', ...before, 'get', 'handler', 'user'],
        [...wires, ['s', 'get'], ['get', 'handler', 0, 'error'], ['s', 'user']],
      ),
      new Map(),
    );
    return order.whereToWire('user', 'get');
  };
  expect(wireWith(4)).toEqual({ to: 'user', onFailure: { of: 'get', from: 'handler' } });
  expect(wireWith(14)).toBeNull();
});

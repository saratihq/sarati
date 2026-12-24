import { compileWorkflowIrDag } from '../compiler/compile-ir-dag';
import type { WorkflowIR } from '../ir/models';
import { lostTools } from './lost-tools';

/** Every look into a map, a set or a list while `run` runs, and every read of a wire's kind. */
function workOf(ir: WorkflowIR, run: (ir: WorkflowIR) => void): number {
  let looks = 0;
  const edges = ir.edges.map((edge) =>
    Object.defineProperty({ ...edge }, 'port_type', {
      enumerable: true,
      get: () => (looks++, edge.port_type),
    }),
  );
  const holders: Array<[object, string]> = [
    [Map.prototype, 'get'],
    [Map.prototype, 'has'],
    [Set.prototype, 'has'],
    [Array.prototype, 'includes'],
  ];
  const kept = holders.map(([on, name]) => Reflect.get(on, name) as (...args: unknown[]) => unknown);
  holders.forEach(([on, name], i) =>
    Reflect.set(on, name, function (this: unknown, ...args: unknown[]) {
      looks++;
      return Reflect.apply(kept[i]!, this, args);
    }),
  );
  try {
    run({ ...ir, edges });
  } finally {
    holders.forEach(([on, name], i) => Reflect.set(on, name, kept[i]));
  }
  return looks;
}

/** `agents` agents side by side, each with a tool of its own, behind 40 first steps that are all tools of the last one. */
function drawing(agents: number): WorkflowIR {
  const step = (id: string, node_type: string, parameters: object) => ({
    id,
    name: id,
    node_type,
    type_version: 1,
    parameters,
    position: { x: 0, y: 0 },
    metadata: {},
  });
  const wire = (source: string, target: string, port_type = 'main') => ({
    id: `${source}-${target}-${port_type}`,
    source_node_id: source,
    source_port: 0,
    target_node_id: target,
    target_port: 0,
    port_type,
  });
  const text = (id: string) => step(id, 'text.concat', { texts: ['a'], separator: '' });
  const model = { model: { provider: 'claude', model: 'claude-opus-4-8' }, input: 'go' };
  const names = (of: string, count: number) => Array.from({ length: count }, (_, i) => `${of}${i}`);
  const firsts = names('first', 40);
  const all = names('agent', agents);
  return {
    version: '1',
    name: 'Many agents',
    description: '',
    nodes: [
      step('start', 'orchestr:trigger', {}),
      text('join'),
      ...firsts.map(text),
      ...all.flatMap((id) => [step(id, 'orchestr:agent', model), text(`${id}_tool`)]),
    ],
    edges: [
      ...firsts.flatMap((id) => [wire('start', id), wire(id, 'join')]),
      ...all.flatMap((id) => [wire('join', id), wire(id, `${id}_tool`, 'tool')]),
      ...firsts.map((id) => wire(all.at(-1)!, id, 'tool')),
    ],
    settings: {},
    metadata: {},
  } as unknown as WorkflowIR;
}

describe('what a run does not give the agents of a drawing', () => {
  it('is found with work that grows as the drawing does, not with its square', () => {
    const work = (agents: number): number => {
      const ir = drawing(agents);
      const plan = compileWorkflowIrDag(ir);
      let found = 0;
      const looks = workOf(ir, (counted) => (found = lostTools(counted, plan).length));
      expect(found).toBe(agents);
      return looks;
    };
    expect(work(200) / work(100)).toBeLessThan(2.2);
  });
});

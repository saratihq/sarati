import { emptySettings, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import type { DagAgentActionTool } from '../runtime/agent';
import type {
  DagActionNode,
  DagAgentNode,
  DagForEachNode,
  DagIfNode,
  DagPlan,
  DagSwitchNode,
  DagWhileNode,
} from '../runtime/dag-plan';
import { drawn } from '../runtime/failure-output.drawings.testkit';
import { documentOf, settingFor } from '../runtime/failure-output.engine.testkit';
import { MAX_PLAN_BYTES, PlanRoom, planRefusal } from '../runtime/plan-size';
import { compileForCall } from './compile-for-run';
import { compileWorkflowIrDag, withoutErrorOutputs } from './compile-ir-dag';

// A native public action compiles directly, keeping the fixtures about topology.
const ACTION = 'text.concat';

function act(id: string): IRNode {
  return {
    id,
    name: id,
    node_type: ACTION,
    type_version: 1,
    parameters: {},
    position: { x: 0, y: 0 },
    metadata: {},
  };
}
function ifNode(id: string, op = 'truthy', extra: Record<string, unknown> = {}): IRNode {
  return { ...act(id), node_type: 'orchestr:if', parameters: { left: `{{trigger.${id}}}`, op, ...extra } };
}
function edge(source: string, target: string, sourcePort = 0): IREdge {
  return {
    id: `${source}->${target}:${sourcePort}`,
    source_node_id: source,
    source_port: sourcePort,
    target_node_id: target,
    target_port: 0,
    port_type: 'main',
  };
}
function errEdge(source: string, target: string): IREdge {
  return { ...edge(source, target), id: `${source}=err=>${target}`, port_type: 'error' };
}
function loopNode(id: string, params: Record<string, unknown> = {}): IRNode {
  return { ...act(id), node_type: 'orchestr:loop', parameters: { items: '{{seed.rows}}', ...params } };
}
function switchNode(id: string, cases: Array<Record<string, unknown>>): IRNode {
  return { ...act(id), node_type: 'orchestr:switch', parameters: { cases } };
}
/** The plan of a run an earlier version started, and of a drawing whose error outputs can't be paths. */
const asLanes = (drawn: WorkflowIR, room?: PlanRoom | null): DagPlan =>
  compileWorkflowIrDag(drawn, undefined, room, 'lanes');
function ir(nodes: IRNode[], edges: IREdge[]): WorkflowIR {
  return { version: '1', name: 'wf', description: '', nodes, edges, settings: emptySettings(), metadata: {} };
}

/** Every guard's source must be present and appear at an earlier index (topo validity). */
function assertGuardsPrecede(plan: DagPlan): void {
  const index = new Map(plan.nodes.map((n, i) => [n.id, i]));
  for (const node of plan.nodes) {
    for (const g of node.guards) {
      expect(index.has(g.source)).toBe(true);
      expect(index.get(g.source)!).toBeLessThan(index.get(node.id)!);
    }
  }
}
const byId = (plan: DagPlan, id: string): DagActionNode =>
  plan.nodes.find((n) => n.id === id) as DagActionNode;

describe('compileWorkflowIrDag (flat-DAG compiler, slice 1)', () => {
  it('flattens a linear chain into guarded nodes in dependency order', () => {
    const plan = compileWorkflowIrDag(ir([act('c'), act('a'), act('b')], [edge('a', 'b'), edge('b', 'c')]));
    expect(plan.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c']);
    expect(byId(plan, 'a').guards).toEqual([]);
    expect(byId(plan, 'b').guards).toEqual([{ source: 'a', port: 0 }]);
    expect(byId(plan, 'c').guards).toEqual([{ source: 'b', port: 0 }]);
    assertGuardsPrecede(plan);
  });

  it('encodes IF then/else as guards on port 0 / port 1', () => {
    const plan = compileWorkflowIrDag(
      ir(
        [ifNode('check', 'lt', { left: '{{trigger.amount}}', right: 100 }), act('auto'), act('manual')],
        [edge('check', 'auto'), edge('check', 'manual', 1)],
      ),
    );
    const check = byId(plan, 'check') as unknown as DagIfNode;
    expect(check.kind).toBe('if');
    expect(check.condition).toEqual({ left: '{{trigger.amount}}', op: 'lt', right: 100 });
    // then → port 0 (live only if the condition held); else → port 1.
    expect(byId(plan, 'auto').guards).toEqual([{ source: 'check', port: 0 }]);
    expect(byId(plan, 'manual').guards).toEqual([{ source: 'check', port: 1 }]);
    assertGuardsPrecede(plan);
  });

  it('fans out: one source becomes a guard on each of its targets', () => {
    const plan = compileWorkflowIrDag(ir([act('a'), act('x'), act('y')], [edge('a', 'x'), edge('a', 'y')]));
    expect(byId(plan, 'x').guards).toEqual([{ source: 'a', port: 0 }]);
    expect(byId(plan, 'y').guards).toEqual([{ source: 'a', port: 0 }]);
    assertGuardsPrecede(plan);
  });

  it('fans in a diamond: the join appears ONCE with a guard per inflow', () => {
    // split → m1, split → m2, m1 → join, m2 → join
    const plan = compileWorkflowIrDag(
      ir(
        [act('split'), act('m1'), act('m2'), act('join')],
        [edge('split', 'm1'), edge('split', 'm2'), edge('m1', 'join'), edge('m2', 'join')],
      ),
    );
    expect(plan.nodes.filter((n) => n.id === 'join')).toHaveLength(1);
    expect(byId(plan, 'join').guards).toEqual([
      { source: 'm1', port: 0 },
      { source: 'm2', port: 0 },
    ]);
    assertGuardsPrecede(plan);
  });

  it('fans in a plain reconvergence alongside an IF: the join appears ONCE with both inflows', () => {
    // a → x, a → y (plain fan-out), x → j, y → j (reconverge), j → check(if): the join
    // must appear ONCE, carrying both inflows.
    const workflow = ir(
      [act('a'), act('x'), act('y'), act('j'), ifNode('check')],
      [edge('a', 'x'), edge('a', 'y'), edge('x', 'j'), edge('y', 'j'), edge('j', 'check')],
    );
    const plan = compileWorkflowIrDag(workflow);
    expect(plan.nodes.filter((n) => n.id === 'j')).toHaveLength(1);
    expect(byId(plan, 'j').guards).toEqual([
      { source: 'x', port: 0 },
      { source: 'y', port: 0 },
    ]);
    expect(byId(plan, 'check').guards).toEqual([{ source: 'j', port: 0 }]);
    assertGuardsPrecede(plan);
  });

  it('peels an error output into a nested sub-DagPlan (the recursion) where it is no path', () => {
    // main → after (main flow) ; main → handler (error output)
    const plan = asLanes(
      ir([act('main'), act('after'), act('handler')], [edge('main', 'after'), errEdge('main', 'handler')]),
    );
    // The error lane is peeled OUT of the main flow…
    expect(plan.nodes.map((n) => n.id)).toEqual(['main', 'after']);
    expect(byId(plan, 'after').guards).toEqual([{ source: 'main', port: 0 }]);
    // …and attached as a nested sub-plan (recursively compiled, its own roots ungated).
    const lane = byId(plan, 'main').onErrorBranch;
    expect(lane?.id).toBe('wf#main:error');
    expect(lane?.nodes.map((n) => n.id)).toEqual(['handler']);
    expect(lane?.nodes[0]?.guards).toEqual([]);
  });

  it('is deterministic: the same IR yields the same node order and guards', () => {
    const build = (): DagPlan =>
      compileWorkflowIrDag(
        ir(
          [act('split'), act('m1'), act('m2'), act('join')],
          [edge('split', 'm1'), edge('split', 'm2'), edge('m1', 'join'), edge('m2', 'join')],
        ),
      );
    expect(build()).toEqual(build());
    // Tie-break is IR node order: ready peers emit in the order they appear in `nodes`.
    expect(build().nodes.map((n) => n.id)).toEqual(['split', 'm1', 'm2', 'join']);
  });

  describe('a cycle is refused naming its steps in wire order', () => {
    const named = (id: string, name: string): IRNode => ({ ...act(id), name });
    const trigger = { ...act('t'), node_type: 'orchestr:trigger' };
    const FORWARD = ' A run only moves forward — to repeat steps, put them in the body of a Loop.';
    const RETRY = ' To try a step again, set its Retry on failure instead.';
    const LOOPS_BY_ITSELF =
      'Loop "loop" repeats its body by itself — leave the last step of the body unconnected.';
    const unwired = (handler: string) =>
      ` Loop "loop" repeats its body by itself — remove the wire from "${handler}" to it.`;
    const refusals: Array<[string, IRNode[], IREdge[], string, string]> = [
      [
        'in the main flow, leaving out the steps around it',
        [trigger, act('pre'), named('a', 'Check status'), named('b', 'Pause'), act('post')],
        [edge('t', 'pre'), edge('pre', 'a'), edge('a', 'b'), edge('b', 'a'), edge('b', 'post')],
        `These steps form a cycle: "Check status" → "Pause" → "Check status".${FORWARD}`,
        'a',
      ],
      [
        'inside a loop body',
        [trigger, loopNode('loop'), act('a'), act('b')],
        [edge('t', 'loop'), edge('loop', 'a'), edge('a', 'b'), edge('b', 'a')],
        `These steps form a cycle: "a" → "b" → "a".${FORWARD}`,
        'a',
      ],
      [
        'a loop body wired back to its loop',
        [trigger, { ...loopNode('loop'), name: 'Each order' }, act('a')],
        [edge('t', 'loop'), edge('loop', 'a'), edge('a', 'loop')],
        'These steps form a cycle: "Each order" → "a" → "Each order". Loop "Each order" repeats its body by itself — leave the last step of the body unconnected.',
        'loop',
      ],
      [
        'a loop body wired back to a step before the loop, which comes first',
        [trigger, act('pre'), loopNode('loop'), act('a')],
        [edge('t', 'pre'), edge('pre', 'loop'), edge('loop', 'a'), edge('a', 'pre')],
        `These steps form a cycle: "pre" → "loop" → "a" → "pre". ${LOOPS_BY_ITSELF}`,
        'pre',
      ],
      [
        'a loop that comes first in the body of another, its own body wired back to it',
        [trigger, loopNode('outer'), loopNode('loop'), act('a')],
        [edge('t', 'outer'), edge('outer', 'loop'), edge('loop', 'a'), edge('a', 'loop')],
        `These steps form a cycle: "loop" → "a" → "loop". ${LOOPS_BY_ITSELF}`,
        'loop',
      ],
      [
        'a loop that comes first after an error output, its body wired back to it',
        [trigger, act('pre'), loopNode('loop'), act('a')],
        [edge('t', 'pre'), errEdge('pre', 'loop'), edge('loop', 'a'), edge('a', 'loop')],
        `These steps form a cycle: "loop" → "a" → "loop". ${LOOPS_BY_ITSELF}`,
        'loop',
      ],
      [
        'the steps after a loop wired back to it',
        [trigger, loopNode('loop'), act('a')],
        [edge('t', 'loop'), edge('loop', 'a', 1), edge('a', 'loop')],
        `These steps form a cycle: "loop" → "a" → "loop".${FORWARD}`,
        'loop',
      ],
      [
        'an error handler wired back to the first step, which failed',
        [trigger, named('a', 'Fetch orders'), named('fix', 'Refresh token'), act('b')],
        [edge('t', 'a'), edge('a', 'b'), errEdge('a', 'fix'), edge('fix', 'a')],
        `The error output of "Fetch orders" leads back to it, which makes a cycle: "Fetch orders" → "Refresh token" → "Fetch orders".${RETRY}`,
        'a',
      ],
      [
        'an error handler wired back to the first step, a later one having failed',
        [trigger, act('first'), act('a'), act('fix')],
        [edge('t', 'first'), edge('first', 'a'), errEdge('a', 'fix'), edge('fix', 'first')],
        `The error output of "a" leads back to it, which makes a cycle: "a" → "fix" → "first" → "a".${RETRY}`,
        'a',
      ],
      [
        'two handlers that handle each other',
        [trigger, act('a'), act('h1'), act('h2')],
        [edge('t', 'a'), errEdge('a', 'h1'), errEdge('h1', 'h2'), errEdge('h2', 'h1')],
        `The error output of "h1" leads back to it, which makes a cycle: "h1" → "h2" → "h1".${RETRY}`,
        'h1',
      ],
      [
        'in a loop body, a handler wired back to the loop',
        [trigger, act('pre'), loopNode('loop'), act('a'), named('b', 'Send invoice'), act('fix')],
        [
          edge('t', 'pre'),
          edge('pre', 'loop'),
          edge('loop', 'a'),
          edge('a', 'b'),
          errEdge('b', 'fix'),
          edge('fix', 'loop'),
        ],
        `The error output of "Send invoice" leads back to the loop it runs in: "Send invoice" → "fix" → "loop".${unwired('fix')}`,
        'b',
      ],
      [
        'in the body of a loop right after the trigger, a handler wired back to the loop',
        [trigger, loopNode('loop'), act('a'), act('fix')],
        [edge('t', 'loop'), edge('loop', 'a'), errEdge('a', 'fix'), edge('fix', 'loop')],
        `The error output of "a" leads back to it, which makes a cycle: "a" → "fix" → "loop" → "a".${unwired('fix')}`,
        'a',
      ],
      [
        'in the body of a loop, a handler wired back to a step before the loop',
        [trigger, act('pre'), act('u'), loopNode('loop'), act('a'), act('fix')],
        [
          edge('t', 'pre'),
          edge('pre', 'u'),
          edge('u', 'loop'),
          edge('loop', 'a'),
          errEdge('a', 'fix'),
          edge('fix', 'pre'),
        ],
        'The error output of "a" leads back to it, which makes a cycle: "a" → "fix" → "pre" → "u" → "loop" → "a". Loop "loop" repeats its body by itself — remove the wire from "fix" to "pre".',
        'a',
      ],
      [
        'an error output of a step after a loop, back to the loop',
        [trigger, loopNode('loop'), act('b'), act('done')],
        [
          edge('t', 'loop'),
          edge('loop', 'b', 0),
          edge('loop', 'done', 1),
          errEdge('b', 'done'),
          errEdge('done', 'loop'),
        ],
        `The error output of "done" leads back to it, which makes a cycle: "done" → "loop" → "done".${RETRY}`,
        'done',
      ],
      [
        'a loop an error output leads to, its body wired back to the step that fails',
        [trigger, act('a'), loopNode('loop'), act('b')],
        [edge('t', 'a'), errEdge('a', 'loop'), edge('loop', 'b'), edge('b', 'a')],
        'The error output of "a" leads back to it, which makes a cycle: "a" → "loop" → "b" → "a". Loop "loop" repeats its body by itself — remove the wire from "b" to "a".',
        'a',
      ],
      [
        'in a loop body, the handler of a handler wired back to the loop',
        [trigger, loopNode('loop'), act('a'), act('h1'), act('h2')],
        [edge('t', 'loop'), edge('loop', 'a'), errEdge('a', 'h1'), errEdge('h1', 'h2'), edge('h2', 'loop')],
        `The error output of "a" leads back to it, which makes a cycle: "a" → "h1" → "h2" → "loop" → "a".${unwired('h2')}`,
        'a',
      ],
      [
        'in a loop body, only the second of two handlers wired back to the loop',
        [trigger, loopNode('loop'), act('a'), act('b'), act('h1'), act('h2')],
        [
          edge('t', 'loop'),
          edge('loop', 'a'),
          edge('a', 'b'),
          errEdge('a', 'h1'),
          errEdge('b', 'h2'),
          edge('h2', 'loop'),
        ],
        `The error output of "b" leads back to it, which makes a cycle: "b" → "h2" → "loop" → "a" → "b".${unwired('h2')}`,
        'b',
      ],
      [
        'after a loop, a handler wired back to the loop',
        [trigger, loopNode('loop'), act('a'), act('z'), act('fix')],
        [
          edge('t', 'loop'),
          edge('loop', 'a'),
          edge('loop', 'z', 1),
          errEdge('z', 'fix'),
          edge('fix', 'loop'),
        ],
        `The error output of "z" leads back to it, which makes a cycle: "z" → "fix" → "loop" → "z".${RETRY}`,
        'z',
      ],
    ];
    it.each(refusals)('%s', (_drawing, nodes, edges, message, nodeId) => {
      let refused: unknown;
      try {
        compileWorkflowIrDag(ir(nodes, edges));
      } catch (err) {
        refused = err;
      }
      expect(refused).toMatchObject({ message, details: { node_id: nodeId } });
    });
  });
});

describe('compileWorkflowIrDag — Loop-Over-Items (slice 6)', () => {
  const forEachById = (plan: DagPlan, id: string): DagForEachNode =>
    plan.nodes.find((n) => n.id === id) as unknown as DagForEachNode;

  it('lowers orchestr:loop to a forEach node, peels the body (port 0), keeps the after step (port 1)', () => {
    // seed → loop ; loop --body(0)--> work ; loop --after(1)--> done
    const plan = compileWorkflowIrDag(
      ir(
        [
          act('seed'),
          loopNode('loop', { items: '{{seed.rows}}', item_var: 'row' }),
          act('work'),
          act('done'),
        ],
        [edge('seed', 'loop'), edge('loop', 'work', 0), edge('loop', 'done', 1)],
      ),
    );
    // The loop node is a forEach in the MAIN flow; the body node is peeled OUT.
    expect(plan.nodes.map((n) => n.id)).toEqual(['seed', 'loop', 'done']);
    const loop = forEachById(plan, 'loop');
    expect(loop.kind).toBe('forEach');
    expect(loop.items).toBe('{{seed.rows}}');
    expect(loop.itemVar).toBe('row');
    expect(loop.guards).toEqual([{ source: 'seed', port: 0 }]);
    // Body is a nested sub-plan; its root (work) is ungated (the loop→body edge is peeled).
    expect(loop.body.nodes.map((n) => n.id)).toEqual(['work']);
    expect(loop.body.nodes[0]?.guards).toEqual([]);
    // The after step stays in the main flow, guarded on the loop's own output (port 1).
    expect(byId(plan, 'done').guards).toEqual([{ source: 'loop', port: 1 }]);
    assertGuardsPrecede(plan);
  });

  it('reads the edges by their endpoints: ids that repeat give the plan unique ids give', () => {
    const nodes = [act('seed'), loopNode('loop'), act('work'), act('done')];
    const edges = [edge('seed', 'loop'), edge('loop', 'work', 0), edge('loop', 'done', 1)];
    const relabelled = (ids: string[]) => edges.map((e, i) => ({ ...e, id: ids[i]! }));
    const plan = compileWorkflowIrDag(ir(nodes, edges));
    for (const ids of [
      ['e', 'e', 'e'],
      ['body', 'body', 'after'],
      ['before', 'body', 'body'],
    ]) {
      expect(compileWorkflowIrDag(ir(nodes, relabelled(ids)))).toEqual(plan);
    }
  });

  it('defaults item_var to "item" and carries a multi-node body sub-graph', () => {
    // loop --body--> b1 → b2 (a two-step body chain)
    const plan = compileWorkflowIrDag(
      ir(
        [loopNode('loop', { items: '{{seed.rows}}' }), act('b1'), act('b2')],
        [edge('loop', 'b1', 0), edge('b1', 'b2')],
      ),
    );
    const loop = forEachById(plan, 'loop');
    expect(loop.itemVar).toBe('item');
    expect(loop.body.nodes.map((n) => n.id)).toEqual(['b1', 'b2']);
    expect(loop.body.nodes.find((n) => n.id === 'b2')?.guards).toEqual([{ source: 'b1', port: 0 }]);
  });

  it('takes a list written into Items as JSON, references in it kept, and any other text as it is', () => {
    const itemsOf = (items: string): unknown => {
      const nodes = [act('seed'), loopNode('loop', { items }), act('work')];
      const edges = [edge('seed', 'loop'), edge('loop', 'work', 0)];
      return forEachById(compileWorkflowIrDag(ir(nodes, edges)), 'loop').items;
    };
    expect(itemsOf('["ana", "ben"]')).toEqual(['ana', 'ben']);
    expect(itemsOf(' [\n  1,\n  {"id": "{{seed.id}}"}\n] ')).toEqual([1, { id: '{{seed.id}}' }]);
    expect(itemsOf('["{{ $node[\\"seed\\"].json.id }}"]')).toEqual(['{{seed.body.id}}']);
    expect(itemsOf('[]')).toEqual([]);
    // As copied from a web page or a file: a byte order mark, no-break spaces.
    expect(itemsOf('\uFEFF\u00A0["ana", "ben"]\u00A0')).toEqual(['ana', 'ben']);
    for (const text of ['{{seed.rows}}', '[ana, ben]', '[{{seed.a}}, 2]', '{"a": 1}', '5']) {
      expect(itemsOf(text)).toBe(text);
    }
  });

  describe('loops inside one another', () => {
    const loops = (
      count: number,
      inside: (last: string) => { nodes: IRNode[]; edges: IREdge[] },
    ): WorkflowIR => {
      const ids = Array.from({ length: count }, (_, i) => `l${i}`);
      const { nodes, edges } = inside(ids.at(-1)!);
      return ir(
        [...ids.map((id) => loopNode(id)), ...nodes],
        [...ids.slice(1).map((id, i) => edge(ids[i]!, id)), ...edges],
      );
    };
    const drawings: Record<string, (count: number) => WorkflowIR> = {
      'with a step': (count) => loops(count, (last) => ({ nodes: [act('in')], edges: [edge(last, 'in')] })),
      'with a step and what handles its failure': (count) =>
        loops(count, (last) => ({
          nodes: [act('in'), act('handler')],
          edges: [edge(last, 'in'), errEdge('in', 'handler')],
        })),
      'each behind the error output of a step in the one around it': (count) => {
        const drawn = loops(count, () => ({ nodes: [], edges: [] }));
        const inEach = drawn.nodes.map(({ id }) => act(`in_${id}`));
        return {
          ...drawn,
          nodes: [...drawn.nodes, ...inEach],
          edges: [
            ...drawn.nodes.map(({ id }) => edge(id, `in_${id}`)),
            ...drawn.edges.map((e) => errEdge(`in_${e.source_node_id}`, e.target_node_id)),
          ],
        };
      },
    };
    const tooDeep = { message: 'This data is nested too deeply: more than 200 levels.', status: 400 };
    const refusalIn = (compile: () => DagPlan): unknown => {
      try {
        return planRefusal(compile());
      } catch (err) {
        return err;
      }
    };

    it.each(Object.keys(drawings))('are compiled to exactly the depth a run can store: %s', (what) => {
      for (const count of [1, 64, 65, 66, 67]) {
        const drawn = drawings[what]!(count);
        const whole = compileWorkflowIrDag(drawn, undefined, null);
        const refusal = refusalIn(() => compileWorkflowIrDag(drawn));
        expect([count, refusal]).toEqual([count, planRefusal(whole)]);
        if (count <= 65) expect(compileWorkflowIrDag(drawn)).toEqual(whole);
        else expect(refusal).toMatchObject({ ...tooDeep, details: { code: 'data_too_deep' } });
      }
    });

    it('are refused past that before the steps inside them are looked at', () => {
      const broken = { ...act('in'), node_type: 'orchestr:wait_for_duration', parameters: {} };
      const drawn = loops(100, (last) => ({ nodes: [broken], edges: [edge(last, 'in')] }));
      expect(refusalIn(() => compileWorkflowIrDag(drawn))).toMatchObject(tooDeep);
      expect(refusalIn(() => compileWorkflowIrDag(drawn, undefined, null))).toMatchObject({
        message: expect.stringContaining('needs an "amount"'),
      });
    });

    it('may be any number beside one another', () => {
      const ids = Array.from({ length: 100 }, (_, i) => `l${i}`);
      const drawn = ir(
        ids.flatMap((id) => [loopNode(id), act(`in_${id}`)]),
        ids.map((id) => edge(id, `in_${id}`)),
      );
      expect(refusalIn(() => compileWorkflowIrDag(drawn))).toBeNull();
    });

    it('may be deeper in a workflow others call, which is stored nowhere whole', () => {
      expect(compileForCall(drawings['with a step']!(100), undefined).nodes).toHaveLength(1);
    });

    it.each([
      ['first of 2', 2, 0],
      ['last of 2', 2, 1],
      ['first of 70', 70, 0],
      ['last of 70', 70, 69],
    ])(
      'runs what a failure in the %s loops leads to once a round, wherever else a failure leads to it',
      (_, count, failing) => {
        const all = Array.from({ length: count }, (_, i) => i);
        const nodes = all.flatMap((i) => [loopNode(`l${i}`), act(`in${i}`)]);
        const wires = all.map((i) => edge(`l${i}`, `in${i}`));
        const plan = compileWorkflowIrDag(
          ir(
            [...nodes, act('other'), act('handler')],
            [...wires, errEdge('other', 'handler'), errEdge(`in${failing}`, 'handler')],
          ),
        );
        expect(plan.nodes.map(({ id }) => id)).not.toContain('handler');
        const { body } = forEachById(plan, `l${failing}`);
        expect(body.nodes.map(({ id }) => id)).toEqual([`in${failing}`, 'handler']);
      },
    );

    it("follows a failure in the flow around them, and none that leaves a loop's body, whichever loop it is", () => {
      const plan = compileWorkflowIrDag(
        ir(
          [loopNode('l0'), loopNode('l1'), ...['a', 'in', 'b', 'after'].map((id) => act(id))],
          [
            edge('l0', 'a'),
            edge('l1', 'in'),
            edge('b', 'after'),
            errEdge('b', 'after'),
            errEdge('in', 'after'),
          ],
        ),
      );
      expect(plan.nodes.find(({ id }) => id === 'after')!.guards.map(({ source }) => source)).toEqual([
        'b',
        'b#error',
      ]);
      expect(forEachById(plan, 'l1').body.nodes.map(({ id }) => id)).toEqual(['in']);
    });

    it('finds a wire back to a loop idle in whichever order the wires were drawn', () => {
      const wires = [
        edge('l0', 'l1'),
        edge('l1', 'l2'),
        edge('l2', 'l3'),
        edge('l3', 'in'),
        errEdge('in', 'l1'),
      ];
      const nodes = [...['l0', 'l1', 'l2', 'l3'].map((id) => loopNode(id)), act('in')];
      const plan = compileWorkflowIrDag(ir(nodes, wires));
      expect(forEachById(forEachById(plan, 'l0').body, 'l1').body.nodes.map(({ id }) => id)).toEqual(['l2']);
      for (const order of [
        [3, 0, 2, 4, 1],
        [4, 3, 2, 1, 0],
      ])
        expect(
          compileWorkflowIrDag(
            ir(
              nodes,
              order.map((i) => wires[i]!),
            ),
          ),
        ).toEqual(plan);
    });

    it('judges a wire back to a loop alike where a loop inside it is begun from outside too', () => {
      const plan = compileWorkflowIrDag(
        ir(
          [
            { ...act('t'), node_type: 'orchestr:trigger' },
            act('start'),
            ...['l0', 'l1', 'l2'].map((id) => loopNode(id)),
            act('in'),
          ],
          [
            errEdge('start', 'l0'),
            edge('l0', 'l1'),
            edge('l1', 'l2'),
            edge('l2', 'in'),
            edge('t', 'l2'),
            errEdge('in', 'l0'),
          ],
        ),
      );
      expect(plan.nodes.map(({ id }) => id)).toEqual(['start', 'l0']);
      const inner = forEachById(forEachById(forEachById(plan, 'l0').body, 'l1').body, 'l2');
      expect(inner.body.nodes.map(({ id }) => id)).toEqual(['in']);
    });
  });

  it('nests a loop inside a loop body (recursive peeling)', () => {
    // outer --body--> inner ; inner --body--> leaf
    const plan = compileWorkflowIrDag(
      ir(
        [
          loopNode('outer', { items: '{{seed.rows}}' }),
          loopNode('inner', { items: '{{item.cols}}' }),
          act('leaf'),
        ],
        [edge('outer', 'inner', 0), edge('inner', 'leaf', 0)],
      ),
    );
    const outer = forEachById(plan, 'outer');
    expect(outer.body.nodes.map((n) => n.id)).toEqual(['inner']);
    const inner = outer.body.nodes.find((n) => n.id === 'inner') as unknown as DagForEachNode;
    expect(inner.kind).toBe('forEach');
    expect(inner.items).toBe('{{item.cols}}');
    expect(inner.body.nodes.map((n) => n.id)).toEqual(['leaf']);
  });

  it('peels an error output INSIDE a forEach body (recursive peel; shared with while) where it is no path', () => {
    // loop --body(0)--> boom ; boom --error--> recover : the error lane lives inside the body,
    // and the body node set must follow the error edge to pull `recover` into boom's error lane.
    const plan = asLanes(
      ir(
        [loopNode('loop', { items: '{{seed.rows}}' }), act('boom'), act('recover')],
        [edge('loop', 'boom', 0), errEdge('boom', 'recover')],
      ),
    );
    // recover must NOT leak into the top-level plan.
    expect(plan.nodes.map((n) => n.id)).toEqual(['loop']);
    const loop = forEachById(plan, 'loop');
    expect(loop.body.nodes.map((n) => n.id)).toEqual(['boom']); // recover peeled into boom's error lane
    const boom = loop.body.nodes.find((n) => n.id === 'boom') as DagActionNode;
    expect(boom.onErrorBranch?.nodes.map((n) => n.id)).toEqual(['recover']);
  });

  it('rejects a loop whose body reconverges into the main flow', () => {
    // loop --body--> work → done, and loop --after--> done : `done` is in BOTH the
    // main flow (via after) and reachable from the body → the body merges back in.
    expect(() =>
      compileWorkflowIrDag(
        ir(
          [loopNode('loop'), act('work'), act('done')],
          [edge('loop', 'work', 0), edge('work', 'done'), edge('loop', 'done', 1)],
        ),
      ),
    ).toThrow(/main flow/i);
  });

  it('rejects a loop with no "items" expression', () => {
    expect(() =>
      compileWorkflowIrDag(ir([loopNode('loop', { items: '' }), act('work')], [edge('loop', 'work', 0)])),
    ).toThrow(/items/i);
  });

  it('lowers an explicit mode:"items" loop to a forEach (the default is unchanged)', () => {
    const plan = compileWorkflowIrDag(
      ir(
        [loopNode('loop', { items: '{{seed.rows}}', mode: 'items' }), act('work')],
        [edge('loop', 'work', 0)],
      ),
    );
    expect((plan.nodes.find((n) => n.id === 'loop') as unknown as DagForEachNode).kind).toBe('forEach');
  });

  it('rejects an unknown loop mode', () => {
    expect(() =>
      compileWorkflowIrDag(
        ir([loopNode('loop', { mode: 'sideways' }), act('work')], [edge('loop', 'work', 0)]),
      ),
    ).toThrow(/unknown mode "sideways"/i);
  });
});

describe('compileWorkflowIrDag — Loop while-mode', () => {
  const whileById = (plan: DagPlan, id: string): DagWhileNode =>
    plan.nodes.find((n) => n.id === id) as unknown as DagWhileNode;
  // A while loop shares the loop node; supply the while params (items is ignored in while mode).
  const whileLoop = (id: string, params: Record<string, unknown> = {}): IRNode =>
    loopNode(id, {
      mode: 'while',
      condition: { left: '{{loopRound}}', op: 'lt', right: 3 },
      max_iterations: 5,
      ...params,
    });

  it('lowers a while loop to a DagWhileNode: condition + maxIterations + a peeled body, after on port 1', () => {
    // seed → loop ; loop --body(0)--> work ; loop --after(1)--> done
    const plan = compileWorkflowIrDag(
      ir(
        [act('seed'), whileLoop('loop'), act('work'), act('done')],
        [edge('seed', 'loop'), edge('loop', 'work', 0), edge('loop', 'done', 1)],
      ),
    );
    // The loop is a `while` step in the MAIN flow; the body is peeled OUT (port 0).
    expect(plan.nodes.map((n) => n.id)).toEqual(['seed', 'loop', 'done']);
    const loop = whileById(plan, 'loop');
    expect(loop.kind).toBe('while');
    expect(loop.condition).toEqual({ left: '{{loopRound}}', op: 'lt', right: 3 });
    expect(loop.maxIterations).toBe(5);
    expect(loop.guards).toEqual([{ source: 'seed', port: 0 }]);
    // Body is a nested sub-plan; its root (work) is ungated — IDENTICAL peel to forEach.
    expect(loop.body.nodes.map((n) => n.id)).toEqual(['work']);
    expect(loop.body.nodes[0]?.guards).toEqual([]);
    // The after step stays in the main flow, guarded on the loop's own output (port 1).
    expect(byId(plan, 'done').guards).toEqual([{ source: 'loop', port: 1 }]);
    assertGuardsPrecede(plan);
  });

  it('translates a condition that references a prior step (like IF/Switch)', () => {
    // seed → loop(while) ; the condition's left is a {{seed.field}} ref, translated like an IF operand.
    const plan = compileWorkflowIrDag(
      ir(
        [
          act('seed'),
          whileLoop('loop', { condition: { left: '{{seed.status}}', op: 'ne', right: 'done' } }),
          act('work'),
        ],
        [edge('seed', 'loop'), edge('loop', 'work', 0)],
      ),
    );
    expect(whileById(plan, 'loop').condition).toEqual({ left: '{{seed.status}}', op: 'ne', right: 'done' });
  });

  it('nests a while loop inside a loop body (recursive peel through the outer loop)', () => {
    // outer(items) --body--> inner(while) ; inner --body--> leaf
    const plan = compileWorkflowIrDag(
      ir(
        [loopNode('outer', { items: '{{seed.rows}}' }), whileLoop('inner'), act('leaf')],
        [edge('outer', 'inner', 0), edge('inner', 'leaf', 0)],
      ),
    );
    const outer = plan.nodes.find((n) => n.id === 'outer') as unknown as DagForEachNode;
    expect(outer.body.nodes.map((n) => n.id)).toEqual(['inner']);
    const inner = outer.body.nodes.find((n) => n.id === 'inner') as unknown as DagWhileNode;
    expect(inner.kind).toBe('while');
    expect(inner.body.nodes.map((n) => n.id)).toEqual(['leaf']);
  });

  it('peels an error output INSIDE a while body (recursive peel through the while) where it is no path', () => {
    // loop --body(0)--> boom ; boom --error--> recover (the error lane lives inside the body)
    const plan = asLanes(
      ir(
        [whileLoop('loop'), act('boom'), act('recover')],
        [edge('loop', 'boom', 0), errEdge('boom', 'recover')],
      ),
    );
    const loop = whileById(plan, 'loop');
    expect(loop.body.nodes.map((n) => n.id)).toEqual(['boom']); // recover peeled OUT of the body
    const boom = loop.body.nodes.find((n) => n.id === 'boom') as DagActionNode;
    expect(boom.onErrorBranch?.nodes.map((n) => n.id)).toEqual(['recover']);
  });

  it('rejects a while loop with a missing max_iterations cap', () => {
    expect(() =>
      compileWorkflowIrDag(
        ir([whileLoop('loop', { max_iterations: undefined }), act('work')], [edge('loop', 'work', 0)]),
      ),
    ).toThrow(/max_iterations/i);
  });

  it('rejects a while loop with a non-positive max_iterations cap', () => {
    expect(() =>
      compileWorkflowIrDag(
        ir([whileLoop('loop', { max_iterations: 0 }), act('work')], [edge('loop', 'work', 0)]),
      ),
    ).toThrow(/max_iterations/i);
  });

  it('rejects a while loop with a non-integer max_iterations cap', () => {
    expect(() =>
      compileWorkflowIrDag(
        ir([whileLoop('loop', { max_iterations: 2.5 }), act('work')], [edge('loop', 'work', 0)]),
      ),
    ).toThrow(/max_iterations/i);
  });

  it('rejects a while loop with no condition', () => {
    expect(() =>
      compileWorkflowIrDag(
        ir([whileLoop('loop', { condition: undefined }), act('work')], [edge('loop', 'work', 0)]),
      ),
    ).toThrow(/condition/i);
  });

  it('rejects a while loop with an unsupported condition op (reuses the native condition compiler)', () => {
    expect(() =>
      compileWorkflowIrDag(
        ir(
          [whileLoop('loop', { condition: { left: '{{loopRound}}', op: 'wat' } }), act('work')],
          [edge('loop', 'work', 0)],
        ),
      ),
    ).toThrow(/unsupported op "wat"/);
  });
});

describe('compileWorkflowIrDag — Switch (orchestr:switch, IF generalized)', () => {
  const switchById = (plan: DagPlan, id: string): DagSwitchNode =>
    plan.nodes.find((n) => n.id === id) as unknown as DagSwitchNode;

  it('lowers orchestr:switch to a flat switch node; case edges → guards on ports 0..N-1, default → port N', () => {
    // route: case 0 → a, case 1 → b, case 2 → c, default(3) → d. All flat (no peeling).
    const plan = compileWorkflowIrDag(
      ir(
        [
          switchNode('route', [
            { left: '{{trigger.kind}}', op: 'eq', right: 'x' },
            { left: '{{trigger.kind}}', op: 'eq', right: 'y' },
            { left: '{{trigger.kind}}', op: 'eq', right: 'z' },
          ]),
          act('a'),
          act('b'),
          act('c'),
          act('d'),
        ],
        [
          edge('route', 'a', 0),
          edge('route', 'b', 1),
          edge('route', 'c', 2),
          edge('route', 'd', 3), // default = cases.length
        ],
      ),
    );
    const routeNode = switchById(plan, 'route');
    expect(routeNode.kind).toBe('switch');
    // One condition per case, IN ORDER — the first-match order is the array order.
    expect(routeNode.cases).toEqual([
      { condition: { left: '{{trigger.kind}}', op: 'eq', right: 'x' } },
      { condition: { left: '{{trigger.kind}}', op: 'eq', right: 'y' } },
      { condition: { left: '{{trigger.kind}}', op: 'eq', right: 'z' } },
    ]);
    // A switch is FLAT: its case/default lanes are plain downstream nodes guarded on its ports.
    expect(byId(plan, 'a').guards).toEqual([{ source: 'route', port: 0 }]);
    expect(byId(plan, 'b').guards).toEqual([{ source: 'route', port: 1 }]);
    expect(byId(plan, 'c').guards).toEqual([{ source: 'route', port: 2 }]);
    expect(byId(plan, 'd').guards).toEqual([{ source: 'route', port: 3 }]);
    // No body/scope peeling — the switch and all its lanes stay in the top-level plan.
    expect(plan.nodes.map((n) => n.id).sort()).toEqual(['a', 'b', 'c', 'd', 'route']);
    assertGuardsPrecede(plan);
  });

  it('translates a case condition that references a prior step (like IF)', () => {
    // seed → route ; the case's left is a {{seed.field}} ref, translated like an IF operand.
    const plan = compileWorkflowIrDag(
      ir(
        [act('seed'), switchNode('route', [{ left: '{{seed.status}}', op: 'eq', right: 'ok' }]), act('a')],
        [edge('seed', 'route'), edge('route', 'a', 0)],
      ),
    );
    expect(switchById(plan, 'route').cases[0]!.condition).toEqual({
      left: '{{seed.status}}',
      op: 'eq',
      right: 'ok',
    });
  });

  it('two case ports reconverge on ONE join node: the join appears once with both port guards', () => {
    // route case0 → j, route case1 → j — a node reachable from two case ports.
    const plan = compileWorkflowIrDag(
      ir(
        [
          switchNode('route', [
            { left: '{{trigger.k}}', op: 'eq', right: 'x' },
            { left: '{{trigger.k}}', op: 'eq', right: 'y' },
          ]),
          act('j'),
        ],
        [edge('route', 'j', 0), edge('route', 'j', 1)],
      ),
    );
    expect(plan.nodes.filter((n) => n.id === 'j')).toHaveLength(1);
    expect(byId(plan, 'j').guards).toEqual([
      { source: 'route', port: 0 },
      { source: 'route', port: 1 },
    ]);
    assertGuardsPrecede(plan);
  });

  it('nests a switch inside a loop body (flat node, recursive peeling of the surrounding loop)', () => {
    // loop --body(0)--> route ; route case0 → work (all inside the loop body sub-plan)
    const plan = compileWorkflowIrDag(
      ir(
        [
          loopNode('loop', { items: '{{seed.rows}}' }),
          switchNode('route', [{ left: '{{item}}', op: 'eq', right: 'go' }]),
          act('work'),
        ],
        [edge('loop', 'route', 0), edge('route', 'work', 0)],
      ),
    );
    const loop = plan.nodes.find((n) => n.id === 'loop') as unknown as DagForEachNode;
    expect(loop.body.nodes.map((n) => n.id)).toEqual(['route', 'work']);
    const routeNode = loop.body.nodes.find((n) => n.id === 'route') as unknown as DagSwitchNode;
    expect(routeNode.kind).toBe('switch');
    expect(loop.body.nodes.find((n) => n.id === 'work')?.guards).toEqual([{ source: 'route', port: 0 }]);
  });

  it('nests a switch inside an IF branch (both flat routers in one plan)', () => {
    // check then(0) → route ; route case0 → a, default(1) → b
    const plan = compileWorkflowIrDag(
      ir(
        [ifNode('check'), switchNode('route', [{ left: '{{trigger.k}}', op: 'truthy' }]), act('a'), act('b')],
        [edge('check', 'route', 0), edge('route', 'a', 0), edge('route', 'b', 1)],
      ),
    );
    expect(byId(plan, 'route').guards).toEqual([{ source: 'check', port: 0 }]);
    expect((plan.nodes.find((n) => n.id === 'route') as unknown as DagSwitchNode).kind).toBe('switch');
    expect(byId(plan, 'a').guards).toEqual([{ source: 'route', port: 0 }]);
    expect(byId(plan, 'b').guards).toEqual([{ source: 'route', port: 1 }]);
    assertGuardsPrecede(plan);
  });

  it('rejects a switch with an empty or missing cases array', () => {
    expect(() =>
      compileWorkflowIrDag(ir([switchNode('route', []), act('a')], [edge('route', 'a', 0)])),
    ).toThrow(/cases/i);
  });

  it('rejects a case with an unsupported op (reuses the native condition compiler)', () => {
    expect(() =>
      compileWorkflowIrDag(
        ir([switchNode('route', [{ left: 'x', op: 'wat' }]), act('a')], [edge('route', 'a', 0)]),
      ),
    ).toThrow(/unsupported op "wat"/);
  });

  it('rejects a case that is not an object condition', () => {
    expect(() =>
      compileWorkflowIrDag(
        ir(
          [switchNode('route', ['not-an-object' as unknown as Record<string, unknown>]), act('a')],
          [edge('route', 'a', 0)],
        ),
      ),
    ).toThrow(/case 0/i);
  });
});

describe('compileWorkflowIrDag — the lane of an edge that omits port_type', () => {
  // A hand-written document (and every client edge builder) may omit `port_type`; the stored-edge
  // rule says absent = main. The compiler must read it the same way or it drops the edge in silence.
  const laneless = (source: string, target: string, sourcePort = 0): IREdge => {
    const bare: Record<string, unknown> = { ...edge(source, target, sourcePort) };
    delete bare.port_type;
    return bare as unknown as IREdge;
  };

  it('reads an edge with no port_type as the main lane instead of dropping it', () => {
    const plan = compileWorkflowIrDag(ir([act('a'), act('b')], [laneless('a', 'b')]));
    expect(plan.nodes.map((n) => n.id)).toEqual(['a', 'b']);
    expect(byId(plan, 'b').guards).toEqual([{ source: 'a', port: 0 }]);
  });

  it('routes a laneless IF edge onto its then/else port, like an explicit main edge', () => {
    const plan = compileWorkflowIrDag(
      ir([ifNode('gate'), act('yes'), act('no')], [laneless('gate', 'yes', 0), laneless('gate', 'no', 1)]),
    );
    expect(byId(plan, 'yes').guards).toEqual([{ source: 'gate', port: 0 }]);
    expect(byId(plan, 'no').guards).toEqual([{ source: 'gate', port: 1 }]);
  });
});

describe('compileWorkflowIrDag — agent param round-trip (client↔service contract)', () => {
  // The client commits EXACTLY this shape (snake_case keys, `model` as an object), so pin
  // that those params survive compilation and the casing can't silently drift.
  it('carries system_prompt, model {provider, model}, max_steps and binds the tool', () => {
    const agent: IRNode = {
      ...act('assistant'),
      node_type: 'orchestr:agent',
      parameters: {
        system_prompt: 'be helpful',
        model: { provider: 'claude', model: 'claude-opus-4-8' },
        max_steps: 7,
      },
    };
    // One tool binding: `port_type:'tool'` from the agent to an action node (invariant #14).
    const toolEdge: IREdge = {
      ...edge('assistant', 'concat'),
      id: 'assistant=tool=>concat',
      port_type: 'tool',
    };

    const plan = compileWorkflowIrDag(ir([agent, act('concat')], [toolEdge]));

    const compiled = plan.nodes.find((n) => n.id === 'assistant') as unknown as DagAgentNode;
    expect(compiled.kind).toBe('agent');
    // Params survive — the client's snake_case + model object lower to the DagAgentNode fields.
    expect(compiled.systemPrompt).toBe('be helpful');
    expect(compiled.model).toEqual({ provider: 'claude', model: 'claude-opus-4-8' });
    expect(compiled.maxSteps).toBe(7);

    // The tool node is peeled out of the main flow and bound onto the agent.
    expect(plan.nodes.some((n) => n.id === 'concat')).toBe(false);
    expect(compiled.tools).toHaveLength(1);
    const tool = compiled.tools[0] as DagAgentActionTool;
    expect(tool.kind).toBe('action');
    expect(tool.actionId).toBe(ACTION);
  });
});

describe('compileWorkflowIrDag node ids', () => {
  it('refuses a node id holding a character step keys are built from, as an error lane’s handler too', () => {
    for (const id of ['a|b', 'a/b', 'a#error/h', 'a:b']) {
      const refusal = `Node id "${id}" can't contain "|", "/", "#" or ":" — they build its step's key`;
      expect(() => compileWorkflowIrDag(ir([act(id)], []))).toThrow(refusal);
      expect(() => compileWorkflowIrDag(ir([act('boom'), act(id)], [errEdge('boom', id)]))).toThrow(refusal);
    }
  });
});

describe('an error lane several steps share', () => {
  const shared = (): WorkflowIR =>
    ir(
      [act('a'), act('b'), act('tell'), act('log')],
      [edge('a', 'b'), errEdge('a', 'tell'), errEdge('b', 'tell'), edge('tell', 'log')],
    );

  it('is given to each step whole, as a copy nothing else holds', () => {
    const [a, b] = asLanes(shared()).nodes as DagActionNode[];
    expect(a!.onErrorBranch!.nodes.map((n) => [n.id, n.guards])).toEqual([
      ['tell', []],
      ['log', [{ source: 'tell', port: 0 }]],
    ]);
    expect(b!.onErrorBranch!.nodes).toEqual(a!.onErrorBranch!.nodes);
    expect(b!.onErrorBranch!.nodes[0]).not.toBe(a!.onErrorBranch!.nodes[0]);
    expect(b!.onErrorBranch!.nodes[1]!.guards).not.toBe(a!.onErrorBranch!.nodes[1]!.guards);
  });
});

describe('an error output compiled as a path', () => {
  const guardsOf = (nodes: IRNode[], edges: IREdge[]) => {
    const { nodes: steps } = compileWorkflowIrDag(ir(nodes, edges));
    const loop = steps.find((n) => n.kind === 'forEach');
    return Object.fromEntries(
      [...steps, ...(loop?.body.nodes ?? [])].map((n) => [
        n.id,
        n.guards.map(({ source, port }) => `${source}:${port}`),
      ]),
    );
  };

  it('leads to its step in the same plan, which waits for it beside the others', () => {
    const drawn = [act('a'), act('tell'), act('send')];
    expect(guardsOf(drawn, [edge('a', 'send'), errEdge('a', 'tell'), edge('tell', 'send')])).toEqual({
      a: [],
      tell: ['a#error:0'],
      send: ['a:0', 'tell:0'],
    });
  });

  it('makes no plan where an agent is behind a tool its flow or its loop begins with, which as lanes runs without its tools', () => {
    const drawings: Array<[shape: string, tool: string | null]> = [
      ['S>G:G; G~S; G~t', 'S'],
      ['S>K; K>G:G; G~S; G~t; G!h', 'S'],
      ['T>A; A>L:L; L*S; S>G:G; G~t; G~S', 'S'],
      ['S>L:L; L*G:G; G~t; L>1>H:G; H~S', 'S'],
      ['T>A; A>G:G; G~t; G!h', null],
      ['T>A; A>L:L; L*G:G; G~t; A!H:G; H~u', null],
      ['T>A; A>L:L; L*B; B>M:L; M*G:G; G~t', null],
    ];
    for (const [shape, tool] of drawings) {
      const drawing = drawn(shape);
      const document = documentOf(drawing, settingFor(0, drawing, 'nothing'));
      expect(() => asLanes(document)).not.toThrow();
      const asPaths = expect(() => compileWorkflowIrDag(document));
      if (tool === null) asPaths.not.toThrow();
      else asPaths.toThrow(`"${tool}" can't be an agent's tool`);
    }
  });

  it('is not followed over the edge of a loop, from inside or from outside', () => {
    const drawn = [act('seed'), loopNode('loop'), act('x'), act('alert'), act('done')];
    const wired = [edge('seed', 'loop'), edge('loop', 'x', 0), edge('loop', 'done', 1)];
    const inside = { seed: [], loop: ['seed:0'], done: ['loop:1'] };
    expect(guardsOf(drawn, [...wired, errEdge('x', 'done'), errEdge('x', 'alert')])).toEqual({
      ...inside,
      x: [],
      alert: ['x#error:0'],
    });
    expect(guardsOf(drawn, [...wired, errEdge('seed', 'x'), errEdge('seed', 'alert')])).toEqual({
      ...inside,
      x: [],
      alert: ['seed#error:0'],
    });
  });

  it('leads from a step after a loop to its handler, though a step of the loop is wired to that step too', () => {
    const drawn = [act('seed'), loopNode('loop'), act('x'), act('done'), act('alert')];
    const wired = [edge('seed', 'loop'), edge('loop', 'x', 0), edge('loop', 'done', 1)];
    expect(guardsOf(drawn, [...wired, errEdge('x', 'done'), errEdge('done', 'alert')])).toEqual({
      seed: [],
      loop: ['seed:0'],
      x: [],
      done: ['loop:1'],
      alert: ['done#error:0'],
    });
    const also = [...wired, errEdge('x', 'done'), errEdge('done', 'alert')];
    const both = [errEdge('x', 'note'), errEdge('alert', 'note')];
    expect(guardsOf([...drawn, act('note')], [...also, ...both])).toMatchObject({
      alert: ['done#error:0'],
      note: ['x#error:0'],
    });
  });

  it('makes no plan where two loops share what handles their failures', () => {
    const drawn = [loopNode('loop'), act('x'), loopNode('next'), act('y'), act('alert')];
    const wired = [edge('loop', 'x', 0), edge('loop', 'next', 1), edge('next', 'y', 0)];
    const shared = [...wired, errEdge('x', 'alert'), errEdge('y', 'alert')];
    for (const compile of [compileWorkflowIrDag, asLanes])
      expect(() => compile(ir(drawn, shared))).toThrow('Loop bodies overlap at "alert"');
  });

  it('leads to a step after a loop, though a step of a loop inside that one is wired back to it', () => {
    const drawn = [{ ...act('t'), node_type: 'orchestr:trigger' }, act('beside'), loopNode('loop')];
    const wired = [
      ...[edge('t', 'beside'), edge('t', 'loop'), edge('loop', 'each', 0), edge('each', 'x', 0)],
      ...[errEdge('x', 'loop'), edge('loop', 'done', 1), errEdge('beside', 'done')],
    ];
    expect(guardsOf([...drawn, loopNode('each'), act('x'), act('done')], wired)).toMatchObject({
      loop: [],
      done: ['loop:1', 'beside#error:0'],
    });
    const seeded = [errEdge('seed', 'loop'), ...wired.filter((e) => e.source_node_id !== 't')];
    const alone = [act('seed'), act('beside'), loopNode('loop'), loopNode('each'), act('x'), act('done')];
    expect(guardsOf(alone, seeded)).toMatchObject({
      loop: ['seed#error:0'],
      done: ['loop:1', 'beside#error:0'],
    });
  });

  it('is not followed from a step of a loop back to the loop, whatever starts the loop', () => {
    const [loop, back] = [
      [loopNode('loop'), act('x')],
      [edge('loop', 'x', 0), errEdge('x', 'loop')],
    ];
    const trigger = { ...act('t'), node_type: 'orchestr:trigger' };
    expect(guardsOf([trigger, ...loop], [edge('t', 'loop'), ...back])).toEqual({ loop: [], x: [] });
    expect(guardsOf([act('seed'), ...loop], [errEdge('seed', 'loop'), ...back])).toEqual({
      seed: [],
      loop: ['seed#error:0'],
      x: [],
    });
  });
});

describe('a workflow too large for a run', () => {
  const row = (count: number, prefix: string): IRNode[] =>
    Array.from({ length: count }, (_, i) => act(`${prefix}${i}`));
  /** `sharing` steps whose error outputs lead into one path of `path` steps, each wired to the `wires` after it, and `more` steps beside them; its last leads back to the second of them, so it is no path. */
  const sharedPath = (sharing: number, path: number, { wires = 1, more = 0 } = {}): WorkflowIR => {
    const [from, to] = [row(sharing, 'a'), row(path, 'b')];
    const within = to.flatMap(({ id }, i) => to.slice(i + 1, i + 1 + wires).map((next) => edge(id, next.id)));
    const back = [edge('a0', 'a1'), edge(to.at(-1)!.id, 'a1')];
    const errors = from.map(({ id }) => errEdge(id, 'b0'));
    return ir([...from, ...to, ...row(more, 'c')], [...errors, ...within, ...back]);
  };
  const refusalOf = (drawn: WorkflowIR, room?: PlanRoom): Error | null => {
    try {
      asLanes(drawn, room);
      return null;
    } catch (err) {
      return err as Error;
    }
  };

  it('is refused as its plan would be, at the same step', () => {
    const most = sharedPath(100, 99);
    const plan = asLanes(most);
    expect(planRefusal(plan)).toBeNull();
    for (const over of [sharedPath(100, 99, { more: 1 }), sharedPath(101, 99)]) {
      const whole = asLanes(over, null);
      expect(refusalOf(over)).toEqual(planRefusal(whole));
    }
  });

  it('is refused for its wires alone where they come to more than a run stores', () => {
    const drawn = sharedPath(99, 99, { wires: 60 });
    expect(refusalOf(drawn)?.message).toContain('come to more than 4 MB');
    const whole = asLanes(drawn, null);
    expect(planRefusal(whole)?.message).toBe(refusalOf(drawn)?.message);
    expect(JSON.stringify(whole).length).toBeGreaterThan(MAX_PLAN_BYTES);
  });

  it('is refused later where another workflow calls it, at a maximum of its own', () => {
    const large = sharedPath(200, 60);
    expect(refusalOf(large)?.message).toContain('come to more than 10,000 steps');
    expect(compileForCall(large, 'called').nodes).toHaveLength(200);
    expect(() => compileForCall(sharedPath(700, 80), 'called')).toThrow('come to more than 50,000 steps');
  });

  it('is refused before an error path is copied once', () => {
    const taken: number[] = [];
    class Watched extends PlanRoom {
      override take(steps: number, wires: number): void {
        taken.push(steps);
        super.take(steps, wires);
      }
    }
    expect(refusalOf(sharedPath(500, 499), new Watched())?.message).toContain('10,000 steps');
    expect(taken).toEqual([500]);
    taken.length = 0;
    expect(refusalOf(sharedPath(2, 3), new Watched())).toBeNull();
    expect(taken).toEqual([2, 3, 3]);
  });

  it('comes to no more than was drawn without its error outputs', () => {
    const plan = compileWorkflowIrDag(withoutErrorOutputs(sharedPath(500, 499)));
    expect(plan.nodes).toHaveLength(999);
  });
});

import { threeWayMerge, type LedStep, type MergeResolution } from '../ir/merge';
import type { IREdge, WorkflowIR } from '../ir/models';
import { withStepsLeftAlone } from './steps-left-alone';

/** A workflow from its connections: `a>b` on the main lane, `a!b` on the error lane, `a` a step on its own. */
function flow(connections: string, names: Record<string, string> = {}): WorkflowIR {
  const parts = connections.split(' ').map((c) => /^(\w+)(?:([>!])(\w+))?$/.exec(c)!);
  const ids = [...new Set(parts.flatMap(([, from, , to]) => (to ? [from!, to] : [from!])))];
  return {
    version: '1',
    name: 'left-alone',
    description: '',
    nodes: ids.map((id) => ({
      id,
      name: names[id] ?? id.toUpperCase(),
      node_type: id === 'hook' ? 'orchestr:webhook' : 'text.concat',
      type_version: 1,
      parameters: { text: names[id] ?? '' },
      position: { x: 0, y: 0 },
      metadata: {},
    })),
    edges: parts.flatMap(([id, from, lane, to]): IREdge[] =>
      to
        ? [
            {
              id,
              source_node_id: from!,
              source_port: 0,
              target_node_id: to,
              target_port: 0,
              port_type: lane === '!' ? 'error' : 'main',
            },
          ]
        : [],
    ),
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

type Side = [connections: string, names?: Record<string, string>];

function leftAlone(
  before: Side,
  edits: Side,
  deletes: Side,
  resolutions?: MergeResolution[],
): Record<string, LedStep[]> {
  const answers = [
    [edits, deletes],
    [deletes, edits],
  ].map(([source, target]) => {
    const sides = { ancestor: flow(...before), source: flow(...source!), target: flow(...target!) };
    const { conflicts } = threeWayMerge(sides.ancestor, sides.source, sides.target, resolutions);
    return Object.fromEntries(
      withStepsLeftAlone(conflicts, sides, resolutions).map((c) => [c.node_id, c.leads_to ?? []]),
    );
  });
  expect(answers[1]).toEqual(answers[0]);
  return answers[0]!;
}

const step = (id: string, also_from: string[] = [], node_name = id.toUpperCase()): LedStep => ({
  node_id: id,
  node_name,
  also_from,
});

describe('withStepsLeftAlone: what accepting a deletion leaves with nothing before it', () => {
  const edited = { check: 'Check stock' };

  it.each<[string, Side, Side, Side, LedStep[]]>([
    [
      'a step only it led to',
      ['hook>check check>mail'],
      ['hook>check check>mail', edited],
      ['hook mail'],
      [step('mail')],
    ],
    [
      'a step the other side connected to it',
      ['hook>check'],
      ['hook>check check>mail'],
      ['hook'],
      [step('mail')],
    ],
    [
      'every step only it led to',
      ['hook>check check>mail check>log'],
      ['hook>check check>mail check>log', edited],
      ['hook mail log'],
      [step('mail'), step('log')],
    ],
    [
      'a step on its error lane',
      ['hook>check check!mail'],
      ['hook>check check!mail', edited],
      ['hook mail'],
      [step('mail')],
    ],
    [
      'not one something else leads to',
      ['hook>check check>mail hook>log log>mail'],
      ['hook>check check>mail hook>log log>mail', edited],
      ['hook>log log>mail'],
      [],
    ],
    [
      'not one the deleting side connected again',
      ['hook>check check>mail'],
      ['hook>check check>mail', edited],
      ['hook>mail'],
      [],
    ],
    [
      'not one the deleting side deleted too',
      ['hook>check check>mail'],
      ['hook>check check>mail', edited],
      ['hook'],
      [],
    ],
    [
      'not one the editing side disconnected',
      ['hook>check check>mail'],
      ['hook>check mail', edited],
      ['hook mail'],
      [],
    ],
    [
      'one whose other way in was disconnected',
      ['hook>check check>mail log>mail'],
      ['hook>check check>mail log', edited],
      ['hook log>mail'],
      [step('mail')],
    ],
    [
      'by the name one side gave it',
      ['hook>check check>mail'],
      ['hook>check check>mail', { ...edited }],
      ['hook mail', { mail: 'Tell Maya' }],
      [step('mail', [], 'Tell Maya')],
    ],
  ])('names %s', (_, before, edits, deletes, expected) => {
    expect(leftAlone(before, edits, deletes)).toEqual({ check: expected });
  });

  it('says which other deletion has to be accepted too', () => {
    const before = 'hook>check hook>stock check>mail stock>mail';
    expect(leftAlone([before], [before, { check: 'Check', stock: 'Stock' }], ['hook mail'])).toEqual({
      check: [step('mail', ['stock'])],
      stock: [step('mail', ['check'])],
    });
  });

  it('names nothing a step already answered with keep still leads to', () => {
    const before = 'hook>check hook>stock check>mail stock>mail';
    const kept: MergeResolution[] = [{ node_id: 'stock', field_path: null, choice: 'keep' }];
    expect(leftAlone([before], [before, { check: 'Check', stock: 'Stock' }], ['hook mail'], kept)).toEqual({
      check: [],
    });
  });

  it('names nothing when only a trigger is deleted: what it led to ran on every start before', () => {
    expect(leftAlone(['hook>mail'], ['hook>mail', { hook: 'Orders' }], ['mail'])).toEqual({ hook: [] });
  });

  it('leaves other conflicts as they are', () => {
    const sides = {
      ancestor: flow('hook>check'),
      source: flow('hook>check', { check: 'A' }),
      target: flow('hook>check', { check: 'B' }),
    };
    const { conflicts } = threeWayMerge(sides.ancestor, sides.source, sides.target);
    expect(conflicts.length).toBeGreaterThan(0);
    expect(withStepsLeftAlone(conflicts, sides)).toBe(conflicts);
  });

  it('names on random workflows exactly the steps the merge then leaves with nothing before them', () => {
    let seed = 11;
    const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const text = (steps: string[], edges: string[]): string =>
      [...steps, ...edges.filter((e) => steps.includes(e[0]!) && steps.includes(e[2]!))].join(' ');
    const anyEdges = (n: number): string[] =>
      Array.from({ length: n }, () => next(5)).map((at) => `${ids[at]}>${ids[at + 1 + next(5 - at)]}`);
    const alone = (ir: WorkflowIR): string[] =>
      ir.nodes.map((n) => n.id).filter((id) => !ir.edges.some((e) => e.target_node_id === id));

    let named = 0;
    for (let i = 0; i < 4000; i++) {
      const edges = [...new Set(anyEdges(8))];
      const side = (): WorkflowIR => {
        const gone = ids.filter(() => next(3) === 0);
        const edited = Object.fromEntries(ids.filter(() => next(3) === 0).map((id) => [id, 'Edited']));
        const own = [...new Set([...edges.filter(() => next(6) > 0), ...anyEdges(next(3))])];
        return flow(text(ids.filter((id) => !gone.includes(id)).concat('z'), own), edited);
      };
      const sides = { ancestor: flow(text([...ids, 'z'], edges)), source: side(), target: side() };
      const conflicts = withStepsLeftAlone(
        threeWayMerge(sides.ancestor, sides.source, sides.target).conflicts,
        sides,
      );
      const deletions = conflicts.filter((c) => c.kind === 'edit_delete');
      if (deletions.length === 0) continue;
      const deleted = new Set(deletions.filter(() => next(2) === 0).map((c) => c.node_id));
      const merged = (isDeleted: (id: string) => boolean): WorkflowIR =>
        threeWayMerge(
          sides.ancestor,
          sides.source,
          sides.target,
          conflicts.map(({ node_id, field_path, kind }) => ({
            node_id,
            field_path,
            choice: kind === 'field' ? 'source' : isDeleted(node_id) ? 'delete' : 'keep',
          })),
        ).merged!;
      const before = new Set(alone(merged(() => false)));
      const left = alone(merged((id) => deleted.has(id))).filter((id) => !before.has(id));
      const said = deletions
        .filter((c) => deleted.has(c.node_id))
        .flatMap((c) => c.leads_to!)
        .filter((s) => !deleted.has(s.node_id) && s.also_from.every((id) => deleted.has(id)));
      expect([...new Set(said.map((s) => s.node_id))].sort()).toEqual(left.sort());
      named += left.length;
    }
    expect(named).toBeGreaterThan(300);
  });
});

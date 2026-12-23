import { threeWayMerge, type MergeResolution } from '../ir/merge';
import type { IREdge, WorkflowIR } from '../ir/models';
import { conflictsBody } from './merge-conflicts-body';
import { type LedStep, stepsLeftAlone } from './steps-left-alone';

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

function leftAlone(before: Side, edits: Side, deletes: Side, resolutions?: MergeResolution[]): LedStep[] {
  const answers = [
    [edits, deletes],
    [deletes, edits],
  ].map(([source, target]) => {
    const sides = { ancestor: flow(...before), source: flow(...source!), target: flow(...target!) };
    const { conflicts } = threeWayMerge(sides.ancestor, sides.source, sides.target, resolutions);
    return stepsLeftAlone(conflicts, sides, resolutions);
  });
  expect(answers[1]).toEqual(answers[0]);
  return answers[0]!;
}

const step = (
  id: string,
  from: string[] = ['check'],
  node_name = id.toUpperCase(),
  unless_picked: LedStep['unless_picked'] = [],
): LedStep => ({ node_id: id, node_name, from, unless_picked });

describe('stepsLeftAlone: what accepting a deletion leaves with nothing before it', () => {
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
      'a step with a long name, by the start of it',
      ['hook>check check>mail', { mail: 'M'.repeat(200) }],
      ['hook>check check>mail', { ...edited, mail: 'M'.repeat(200) }],
      ['hook mail', { mail: 'M'.repeat(200) }],
      [step('mail', ['check'], `${'M'.repeat(79)}…`)],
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
      [step('mail', ['check'], 'Tell Maya')],
    ],
  ])('names %s', (_, before, edits, deletes, expected) => {
    expect(leftAlone(before, edits, deletes)).toEqual(expected);
  });

  it('says a step once, with every deletion that has to be accepted for it', () => {
    const before = 'hook>check hook>stock check>mail stock>mail';
    expect(leftAlone([before], [before, { check: 'Check', stock: 'Stock' }], ['hook mail'])).toEqual([
      step('mail', ['check', 'stock']),
    ]);
  });

  it('names nothing a step already answered with keep still leads to', () => {
    const before = 'hook>check hook>stock check>mail stock>mail';
    const kept: MergeResolution[] = [{ node_id: 'stock', field_path: null, choice: 'keep' }];
    expect(leftAlone([before], [before, { check: 'Check', stock: 'Stock' }], ['hook mail'], kept)).toEqual(
      [],
    );
  });

  describe('where both branches added a step under one id', () => {
    const [before, edits]: Side[] = [
      ['hook>check'],
      ['hook>check check>mail', { check: 'Check stock', mail: 'Mail Ben' }],
    ];
    const answer = (deletes: Side, resolutions?: MergeResolution[]): LedStep[] => {
      const sides = { ancestor: flow(...before!), source: flow(...edits!), target: flow(...deletes) };
      const { conflicts } = threeWayMerge(sides.ancestor, sides.source, sides.target, resolutions);
      return stepsLeftAlone(conflicts, sides, resolutions);
    };
    const mail = (choice: 'source' | 'target'): MergeResolution[] => [
      { node_id: 'mail', field_path: null, choice },
    ];

    it('counts a connection only while the version of the side it comes from is picked', () => {
      const deletes: Side = ['hook>mail', { mail: 'Mail Ana' }];
      const picks = [{ node_id: 'mail', side: 'target' as const }];
      expect(answer(deletes)).toEqual([step('mail', ['check'], 'Mail Ben', picks)]);
      expect(answer(deletes, mail('target'))).toEqual([]);
      expect(answer(deletes, mail('source'))).toEqual([step('mail', ['check'], 'Mail Ben')]);

      const swapped = { ancestor: flow(...before!), source: flow(...deletes), target: flow(...edits!) };
      const { conflicts } = threeWayMerge(swapped.ancestor, swapped.source, swapped.target);
      expect(stepsLeftAlone(conflicts, swapped)).toEqual([
        step('mail', ['check'], 'Mail Ben', [{ node_id: 'mail', side: 'source' }]),
      ]);
    });

    it('counts one from the step before it as well, when that is the one both added', () => {
      const sides = {
        ancestor: flow('hook>check check>mail'),
        source: flow('hook>check check>mail hook>log', { check: 'Check stock', log: 'Log A' }),
        target: flow('hook>log log>mail', { log: 'Log B' }),
      };
      const { conflicts } = threeWayMerge(sides.ancestor, sides.source, sides.target);
      expect(stepsLeftAlone(conflicts, sides)).toEqual([
        step('mail', ['check'], 'MAIL', [{ node_id: 'log', side: 'target' }]),
      ]);
    });

    it('names nothing when either version has something before it', () => {
      const own = 'hook>check check>mail hook>mail';
      const sides = {
        ancestor: flow(...before!),
        source: flow(own, { check: 'Check stock', mail: 'Mail Ben' }),
        target: flow('hook>log log>mail', { mail: 'Mail Ana' }),
      };
      const { conflicts } = threeWayMerge(sides.ancestor, sides.source, sides.target);
      expect(stepsLeftAlone(conflicts, sides)).toEqual([]);
    });
  });

  it('names nothing when only a trigger is deleted: what it led to ran on every start before', () => {
    expect(leftAlone(['hook>mail'], ['hook>mail', { hook: 'Orders' }], ['mail'])).toEqual([]);
  });

  it('names nothing where no deletion is asked about', () => {
    const sides = {
      ancestor: flow('hook>check'),
      source: flow('hook>check', { check: 'A' }),
      target: flow('hook>check', { check: 'B' }),
    };
    const { conflicts } = threeWayMerge(sides.ancestor, sides.source, sides.target);
    expect(conflicts.length).toBeGreaterThan(0);
    expect(stepsLeftAlone(conflicts, sides)).toEqual([]);
  });

  it('grows with the number of conflicts, not with its square', () => {
    const sizeOf = (count: number): number => {
      const ids = Array.from({ length: count }, (_, i) => `step_${i}_0123456789abcdef0123456789`);
      const after = ['mail', 'log', 'post', 'note', 'tell', 'send', 'save', 'done'];
      // Every other one is deleted by one branch; the rest both branches add, only one of them wired on.
      const wires = (of: string[]): string[] =>
        of.flatMap((id) => [`hook>${id}`, ...after.map((to) => `${id}>${to}`)]);
      const named = (of: string[], tag: string): Record<string, string> =>
        Object.fromEntries(of.map((id) => [id, tag]));
      const [deleted, added] = [ids.filter((_, i) => i % 2 === 0), ids.filter((_, i) => i % 2 === 1)];
      const sides = {
        ancestor: flow(wires(deleted).join(' ')),
        source: flow([...wires(deleted), ...wires(added)].join(' '), named(ids, 'Mine')),
        target: flow(
          ['hook', ...after, ...added.map((id) => `hook>${id}`)].join(' '),
          named(added, 'Theirs'),
        ),
      };
      const { conflicts } = threeWayMerge(sides.ancestor, sides.source, sides.target);
      const leftAlone = stepsLeftAlone(conflicts, sides);
      expect(conflicts).toHaveLength(count);
      expect(leftAlone.map((s) => [s.from.length, s.unless_picked.length])).toEqual(
        after.map(() => [count / 2, count / 2]),
      );
      const heads = { source: 's', target: 't' };
      const outcome = { success: false, mergedVersionId: null, reviews: [], warnings: [] };
      return JSON.stringify(conflictsBody({ ...outcome, conflicts, leftAlone, heads })).length;
    };
    const size = sizeOf(990);
    expect(size).toBeLessThan(2_000_000);
    expect(size / sizeOf(330)).toBeLessThan(3.1);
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
    let bySide = 0;
    for (let i = 0; i < 6000; i++) {
      const edges = [...new Set(anyEdges(8))];
      const before = ids.filter(() => next(3) > 0);
      const side = (tag: string): WorkflowIR => {
        const has = ids.filter(() => next(3) > 0);
        const names = Object.fromEntries(
          ids.filter((id) => !before.includes(id) || next(3) === 0).map((id) => [id, `Edited ${tag}`]),
        );
        const own = [...new Set([...edges.filter(() => next(6) > 0), ...anyEdges(next(3))])];
        return flow(text(has.concat('z'), own), names);
      };
      const sides = { ancestor: flow(text([...before, 'z'], edges)), source: side('a'), target: side('b') };
      const merge = (resolutions?: MergeResolution[]): ReturnType<typeof threeWayMerge> =>
        threeWayMerge(sides.ancestor, sides.source, sides.target, resolutions);
      const answers = merge().conflicts.map((c): MergeResolution => {
        const at = { node_id: c.node_id, field_path: c.field_path };
        if (c.kind === 'edit_delete') return { ...at, choice: next(2) === 0 ? 'delete' : 'keep' };
        const choice = (['source', 'target', 'custom'] as const)[next(3)]!;
        return { ...at, choice, ...(choice === 'custom' && { value: c.source_value }) };
      });
      const given = next(2) === 0 ? [] : answers.filter(() => next(3) === 0);
      const { conflicts } = merge(given);
      const deletions = conflicts.filter((c) => c.kind === 'edit_delete').map((c) => c.node_id);
      if (deletions.length === 0) continue;
      const choiceOn = new Map(answers.map((r) => [r.node_id, r.choice]));
      const isDeleted = (id: string): boolean => choiceOn.get(id) === 'delete';
      const keepAll = answers.map((r): MergeResolution =>
        deletions.includes(r.node_id) && r.field_path === null ? { ...r, choice: 'keep' } : r,
      );
      const wasAlone = new Set(alone(merge(keepAll).merged!));
      const left = alone(merge(answers).merged!).filter((id) => !wasAlone.has(id));
      const said = stepsLeftAlone(conflicts, sides, given)
        .filter((s) => !isDeleted(s.node_id) && s.from.every(isDeleted))
        .filter((s) => !s.unless_picked.some((p) => [p.side, 'custom'].includes(choiceOn.get(p.node_id)!)));
      expect(said.map((s) => s.node_id).sort()).toEqual(left.sort());
      named += left.length;
      bySide += said.filter((s) => s.unless_picked.length > 0).length;
    }
    expect(named).toBeGreaterThan(300);
    expect(bySide).toBeGreaterThan(40);
  });
});

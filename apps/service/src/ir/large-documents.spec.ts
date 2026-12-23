import { computeDiff, stepsSharingAName, type IRDiff } from './diff';
import { threeWayMerge } from './merge';
import type { IREdge, IRNode, WorkflowIR } from './models';

const NAME = 'Quarterly numbers '.repeat(1_000);
const SAID = `${NAME.slice(0, 79)}…`;

const step = (id: string, name: string, parameters: Record<string, unknown> = {}): IRNode => ({
  id,
  name,
  node_type: 'text.concat',
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  credentials: null,
  metadata: {},
});
const workflow = (nodes: IRNode[], edges: IREdge[] = []): WorkflowIR => ({
  version: '1',
  name: 'Large',
  description: '',
  nodes,
  edges,
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});
const wire = (id: string, from: string, to: string, port = 0): IREdge => ({
  id,
  source_node_id: from,
  source_port: port,
  target_node_id: to,
  target_port: 0,
  port_type: 'main',
});
const fields = (count: number, value: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, value]));
const namesIn = ({ entries }: IRDiff) => entries.map((entry) => entry.target_name);
const sizeOf = (list: readonly unknown[]): number =>
  list.reduce<number>((sum, one) => sum + JSON.stringify(one).length, 0);

describe('the list of what changed in a large document', () => {
  it('calls a step by the first 80 characters of its name, and says a new name whole once', () => {
    const [a, b] = [
      workflow([step('a', 'A'), step('b', NAME)]),
      workflow([step('a', NAME), step('c', NAME)]),
    ];
    const diff = computeDiff(a, b);
    expect(namesIn(diff)).toEqual([SAID, SAID, SAID]);
    expect(diff.entries.at(-1)).toMatchObject({ operation: 'rename_node', old_value: 'A', new_value: NAME });
  });

  it('still says which output a connection between two long names leaves by', () => {
    const steps = [step('a', NAME), step('b', NAME)];
    const connected = computeDiff(workflow(steps), workflow(steps, [wire('e', 'a', 'b', 1)]));
    expect(namesIn(connected)).toEqual([`${SAID} (output 2) → ${SAID}`]);
    expect(namesIn(computeDiff(workflow(steps, [wire('e', 'a', 'b')]), workflow(steps)))).toEqual([
      `${SAID} → ${SAID}`,
    ]);
  });

  it('takes two steps whose names only begin alike for two names where it compares, and for one where they are read', () => {
    const [one, other] = [`${NAME}1`, `${NAME}2`];
    const [a, b] = [workflow([step('a', one)]), workflow([step('b', other)])];
    const { renames, entries } = computeDiff(a, b, { detectRenames: true });
    expect(renames).toEqual([{ old_id: 'a', old_name: one, new_id: 'b', new_name: other }]);
    expect(entries).toMatchObject([{ operation: 'rename_node', target_name: SAID }]);
    expect([...stepsSharingAName(a, b)].sort()).toEqual(['a', 'b']);
  });

  it('grows no faster than the document where a step with a long name changed in many places', () => {
    const versions = [0, 1, 2].map((value) => workflow([step('a', NAME, { data: fields(2_000, value) })]));
    const [base, source, target] = versions as [WorkflowIR, WorkflowIR, WorkflowIR];
    expect(computeDiff(base, source).entries).toHaveLength(2_000);
    expect(sizeOf(computeDiff(base, source).entries)).toBeLessThan(1_000_000);
    const { conflicts } = threeWayMerge(base, source, target);
    expect(conflicts).toHaveLength(2_000);
    expect(conflicts[0]!.node_name).toBe(SAID);
    expect(sizeOf(conflicts)).toBeLessThan(1_000_000);
  });

  it('calls a step one side removed by the start of its name too', () => {
    const [base, edited] = [0, 1].map((value) => workflow([step('a', NAME, { value })])) as [
      WorkflowIR,
      WorkflowIR,
    ];
    expect(threeWayMerge(base, edited, workflow([])).conflicts).toMatchObject([
      { kind: 'edit_delete', node_name: SAID },
    ]);
  });
});

describe('many changes inside a place with a long name', () => {
  const KEY = 'k'.repeat(50_000);
  const PLACE = `parameters.data.${KEY}`;
  const version = (inside: Record<string, unknown>, beside: number): WorkflowIR =>
    workflow([step('a', 'A', { data: { [KEY]: inside, beside } })]);
  const counted = (count: number, value: number) => version(fields(count, value), value);
  const pathsIn = (diff: IRDiff) => diff.entries.map((entry) => entry.path);

  it('are told one by one while that takes no more than ten million characters', () => {
    expect(pathsIn(computeDiff(counted(199, 0), counted(199, 1)))).toHaveLength(200);
  });

  it('are one change of that place beyond it, and the others are told as ever', () => {
    const diff = computeDiff(counted(300, 0), counted(300, 1));
    expect(pathsIn(diff)).toEqual(['parameters.data.beside', PLACE]);
    expect(diff.entries[1]).toMatchObject({ old_value: fields(300, 0), new_value: fields(300, 1) });
  });

  it('counts the places of all steps together, those of the settings too', () => {
    const of = (value: number): WorkflowIR => ({
      ...workflow(
        ['a', 'b', 'c'].map((id) => step(id, id, { [KEY]: fields(90, value), short: fields(3, value) })),
      ),
      settings: { execution_order: 'v1', extra: { [KEY]: fields(2, value) } },
    });
    const { entries } = computeDiff(of(0), of(1));
    const told = (id: string) => entries.filter((entry) => entry.target_id === id).length;
    expect(['a', 'b', 'c', 'settings'].map(told)).toEqual([93, 93, 4, 1]);
  });

  it('meet as one conflict where the two sides changed different fields there, and a pick lands that side whole', () => {
    const base = counted(300, 0);
    const [source, target] = [counted(300, 1), version({ ...fields(300, 0), own: 1 }, 0)];
    const { conflicts } = threeWayMerge(base, source, target);
    expect(conflicts.map((conflict) => conflict.field_path)).toEqual([PLACE]);
    const landed = (['source', 'target'] as const).map(
      (choice) => threeWayMerge(base, source, target, [{ node_id: 'a', field_path: PLACE, choice }]).merged!,
    );
    expect(landed.map(({ nodes }) => nodes[0]!.parameters)).toEqual([
      { data: { [KEY]: fields(300, 1), beside: 1 } },
      { data: { [KEY]: { ...fields(300, 0), own: 1 }, beside: 1 } },
    ]);
  });
});

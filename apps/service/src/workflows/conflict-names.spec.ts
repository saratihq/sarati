import type { ConflictEntry } from '../ir/merge';
import type { WorkflowIR } from '../ir/models';
import { withSharedNames } from './conflict-names';

const side = (names: Record<string, string>): WorkflowIR =>
  ({ nodes: Object.entries(names).map(([id, name]) => ({ id, name })), edges: [] }) as unknown as WorkflowIR;

const conflict = (node_id: string, node_name: string, leads_to?: ConflictEntry['leads_to']): ConflictEntry =>
  ({ node_id, node_name, kind: 'edit_delete', field_path: null, leads_to }) as ConflictEntry;

describe('withSharedNames', () => {
  const led = (node_id: string, node_name: string) => ({
    node_id,
    node_name,
    also_from: [],
    unless_picked: [],
  });

  it('marks a step whose name another step of either branch has, in a conflict and in what comes after one', () => {
    const sides = {
      source: side({ a: 'Send', b: 'Log', c: 'Wait' }),
      target: side({ a: 'Send', d: 'Log', c: 'Wait' }),
    };
    const [send, log] = withSharedNames(
      [conflict('a', 'Send', [led('b', 'Log'), led('c', 'Wait')]), conflict('b', 'Log')],
      sides,
    );
    expect([send!.name_shared, ...send!.leads_to!.map((step) => step.name_shared)]).toEqual([
      false,
      true,
      false,
    ]);
    expect(log).toMatchObject({ name_shared: true });
    expect(log).not.toHaveProperty('leads_to', expect.anything());
  });

  it('goes by the name shown, which a branch may since have given to another step', () => {
    const sides = { source: side({ a: 'Send', b: 'Log' }), target: side({ a: 'Post', b: 'Send' }) };
    expect(
      withSharedNames([conflict('a', 'Send'), conflict('a', 'Post')], sides).map((c) => c.name_shared),
    ).toEqual([true, false]);
  });

  it('marks two steps whose long names begin alike, since only their start is shown', () => {
    const [long, said] = ['N'.repeat(200), `${'N'.repeat(79)}…`];
    const sides = {
      source: side({ a: `${long}1`, b: 'Log' }),
      target: side({ a: `${long}1`, c: `${long}2` }),
    };
    expect(
      withSharedNames([conflict('a', said), conflict('b', 'Log')], sides).map((c) => c.name_shared),
    ).toEqual([true, false]);
  });
});

import { computeDiff } from '../ir/diff';
import type { WorkflowIR } from '../ir/models';
import { EXAMPLE_CHANGED, EXAMPLE_LIVE, exampleDocument } from './example-document';

const ir = (showIn: string): WorkflowIR => exampleDocument(showIn) as unknown as WorkflowIR;

describe('the example’s document', () => {
  it('differs from its waiting change in the currencies the invoice asks for, and in nothing else', () => {
    const { entries } = computeDiff(ir(EXAMPLE_LIVE), ir(EXAMPLE_CHANGED));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ operation: 'modify_node', target_id: 'invoice' });
  });

  it('is a new object each time, so laying one version out leaves the other as it was', () => {
    expect(exampleDocument(EXAMPLE_LIVE)).toEqual(exampleDocument(EXAMPLE_LIVE));
    expect(exampleDocument(EXAMPLE_LIVE).nodes).not.toBe(exampleDocument(EXAMPLE_LIVE).nodes);
  });
});

import type { WorkflowEntity } from '../database/entities/workflow.entity';
import { EXAMPLE_SOURCE, eventPayloadOf } from './example-workflow';

const from = (source: string): WorkflowEntity => ({ source }) as WorkflowEntity;

/** Both words are stored, in `workflows.source` and in `domain_events.payload`: changing either is a data migration. */
describe('the example’s stored words', () => {
  it('marks a workflow `example`, and its events `example: true`', () => {
    expect(EXAMPLE_SOURCE).toBe('example');
    expect(eventPayloadOf(from('example'))).toEqual({ example: true });
    expect(eventPayloadOf(from('example'), { deployed: true })).toEqual({ deployed: true, example: true });
  });

  it('leaves every other workflow’s events as they are', () => {
    expect(eventPayloadOf(from('generated'), { deployed: true })).toEqual({ deployed: true });
    expect(eventPayloadOf(from('generated'))).toBeNull();
    expect(eventPayloadOf(null)).toBeNull();
  });
});

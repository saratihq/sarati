import type { WorkflowEntity } from '../database/entities/workflow.entity';

/** What `workflows.source` says of the example a new account opens; set by the server, never read from a request. */
export const EXAMPLE_SOURCE = 'example';

/** Where a workflow came from. */
export type WorkflowSource = 'generated' | typeof EXAMPLE_SOURCE;

/** An event's payload, marked `example: true` when its workflow is the example, so counts can leave it out. */
export function eventPayloadOf(
  wf: Pick<WorkflowEntity, 'source'> | null,
  payload: Record<string, unknown> | null = null,
): Record<string, unknown> | null {
  return wf?.source === EXAMPLE_SOURCE ? { ...payload, example: true } : payload;
}

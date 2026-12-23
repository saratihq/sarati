import { stepIdsByName } from '../ir/diff';
import type { WorkflowIR } from '../ir/models';

/** What a merge says of `steps`, each marked where another step of either branch has its name too. */
export function withSharedNames<T extends { node_id: string; node_name: string }>(
  steps: T[],
  { source, target }: { source: WorkflowIR; target: WorkflowIR },
): (T & { name_shared: boolean })[] {
  const idsOf = stepIdsByName(source, target);
  return steps.map((step) => ({
    ...step,
    name_shared: [...(idsOf.get(step.node_name) ?? [])].some((id) => id !== step.node_id),
  }));
}

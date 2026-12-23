import { stepIdsByName } from '../ir/diff';
import type { ConflictEntry } from '../ir/merge';
import type { WorkflowIR } from '../ir/models';

/** The conflicts, every step they name marked where another step of either branch has that name too. */
export function withSharedNames(
  conflicts: ConflictEntry[],
  { source, target }: { source: WorkflowIR; target: WorkflowIR },
): ConflictEntry[] {
  const idsOf = stepIdsByName(source, target);
  const marked = <T extends { node_id: string; node_name: string }>(
    step: T,
  ): T & { name_shared: boolean } => ({
    ...step,
    name_shared: [...(idsOf.get(step.node_name) ?? [])].some((id) => id !== step.node_id),
  });
  return conflicts.map((c) => ({
    ...marked(c),
    ...(c.leads_to ? { leads_to: c.leads_to.map(marked) } : {}),
  }));
}

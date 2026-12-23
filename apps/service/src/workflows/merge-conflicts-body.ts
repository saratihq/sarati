import type { ConflictEntry } from '../ir/merge';
import type { BranchMergeOutcome } from './branch.service';

/** What a merge that stopped on conflicts answers, whichever door it came through: the conflicts, the steps their deletions can leave alone, and the versions they were read from. */
export function conflictsBody({ conflicts, leftAlone, heads }: BranchMergeOutcome): Record<string, unknown> {
  return {
    status: 'conflicts',
    source_version_id: heads.source,
    target_version_id: heads.target,
    conflicts: conflicts.map(conflictBody),
    steps_left_alone: leftAlone,
  };
}

function conflictBody(c: ConflictEntry): Record<string, unknown> {
  return {
    node_id: c.node_id,
    node_name: c.node_name,
    name_shared: c.name_shared,
    kind: c.kind,
    field_path: c.field_path,
    deleted_on: c.deleted_on ?? null,
    source_value: c.source_value,
    target_value: c.target_value,
    ancestor_value: c.ancestor_value,
  };
}

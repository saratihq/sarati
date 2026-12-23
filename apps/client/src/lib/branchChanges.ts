import type { WorkflowVersionSummary } from "@/api/client";

/** A branch's newest version. Numbers restart on each branch, so the version it was forked from can carry a higher one: that counts only while the branch has none of its own. */
export function newestVersion(versions: WorkflowVersionSummary[]): WorkflowVersionSummary | undefined {
  const own = versions.filter((v) => !v.is_fork_point);
  return (own.length > 0 ? own : versions).reduce<WorkflowVersionSummary | undefined>(
    (newest, v) => (newest && newest.version_number >= v.version_number ? newest : v),
    undefined,
  );
}

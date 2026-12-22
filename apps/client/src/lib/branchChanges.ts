import type { WorkflowVersionSummary } from "@/api/client";

/** True when a branch holds only the main version it was cut from — the service decides every other case. */
export function branchHasNothingNew(versions: WorkflowVersionSummary[]): boolean {
  return versions.length > 0 && versions.every((v) => v.is_fork_point && (v.fork_source_branch || "main") === "main");
}

/** A branch's newest version. Numbers restart on each branch, so the version it was forked from can carry a higher one: that counts only while the branch has none of its own. */
export function newestVersion(versions: WorkflowVersionSummary[]): WorkflowVersionSummary | undefined {
  const own = versions.filter((v) => !v.is_fork_point);
  return (own.length > 0 ? own : versions).reduce<WorkflowVersionSummary | undefined>(
    (newest, v) => (newest && newest.version_number >= v.version_number ? newest : v),
    undefined,
  );
}

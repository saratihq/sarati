import { describe, expect, it } from "vitest";
import type { WorkflowVersionSummary } from "@/api/client";
import { newestVersion } from "@/lib/branchChanges";

const version = (over: Partial<WorkflowVersionSummary>): WorkflowVersionSummary => ({
  id: "v",
  version_number: 1,
  workflow_json: {},
  ...over,
});

describe("newestVersion", () => {
  const own = (n: number) => version({ id: `own-${n}`, version_number: n });
  const fork = (n: number, source = "main") =>
    version({ id: `fork-${n}`, version_number: n, is_fork_point: true, fork_source_branch: source });

  it.each([
    ["a branch saved once, cut from main's v4", [own(1), fork(4)], "own-1"],
    ["a branch with nothing of its own", [fork(4)], "fork-4"],
    ["a branch cut from another branch", [own(2), own(1), fork(6, "feature")], "own-2"],
    ["a branch main was merged into since", [own(3), own(2), own(1), fork(7)], "own-3"],
    ["a branch with more versions than main", [own(6), own(5), own(1), fork(4)], "own-6"],
    ["a branch whose own number equals the one it was cut from", [own(1), fork(1)], "own-1"],
    ["main", [own(1), own(3), own(2)], "own-3"],
  ])("of %s", (_, versions, newest) => {
    expect(newestVersion(versions)?.id).toBe(newest);
    expect(newestVersion([...versions].reverse())?.id).toBe(newest);
  });

  it("is nothing for a branch with no version", () => {
    expect(newestVersion([])).toBeUndefined();
  });
});

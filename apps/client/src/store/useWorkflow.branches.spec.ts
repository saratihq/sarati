import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getWorkflow: vi.fn(),
  listVersions: vi.fn(),
  commitVersion: vi.fn(),
  composeMerge: vi.fn(),
}));

const docOf = (name: string, url = "a") => ({
  version: "1",
  name: "Orders",
  nodes: [{ id: "fetch", name, node_type: "orchestr:code", parameters: { url }, position: { x: 0, y: 0 } }],
  edges: [],
});
const version = (id: string, n: number, name: string, isFork = false): api.WorkflowVersionSummary => ({
  id,
  version_number: n,
  workflow_json: docOf(name),
  is_fork_point: isFork,
});
const mainV4 = version("main-4", 4, "As on main", true);
const laneV1 = version("lane-1", 1, "Saved on the lane");
const store = () => useWorkflow.getState();
const title = () => (store().workflowJson as ReturnType<typeof docOf>).nodes[0]!.name;
const branchHolds = (...versions: api.WorkflowVersionSummary[]) =>
  vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf-1", versions });

/** Takes a save only on the branch's real head, as the service does. */
const serviceHeadIs = (head: string, n: number) =>
  vi.mocked(api.commitVersion).mockImplementation(async (_id, sent) => {
    if (sent.base_version_id !== head) {
      const body = { code: "branch_moved", current_head_version_id: head, current_head_version_number: n, base_version_id: sent.base_version_id };
      throw new api.ApiError("moved", 409, "branch_moved", body);
    }
    return { id: "saved", version_number: n + 1, workflow_json: sent.workflow_json! };
  });

beforeEach(() => {
  vi.clearAllMocks();
  store().reset();
  vi.mocked(api.getWorkflow).mockResolvedValue({ name: "Orders" } as api.WorkflowDetailResponse);
});

describe("the editor on a branch", () => {
  it.each([
    ["saved once, cut from main's v4", [laneV1, mainV4], "Saved on the lane", "lane-1", 1],
    ["with nothing of its own", [mainV4], "As on main", "main-4", 4],
    ["with more versions than main", [version("lane-6", 6, "Sixth"), laneV1, mainV4], "Sixth", "lane-6", 6],
  ])("%s opens its newest version, and saves on it at once", async (_, versions, name, head, n) => {
    branchHolds(...versions);
    serviceHeadIs(head, n);
    expect(await store().loadForEdit("wf-1", "lane")).toBe(true);
    expect(title()).toBe(name);

    store().updateIrNode("fetch", { name: "Edited" });
    expect(await store().saveDeployedEdits()).toEqual({ kind: "committed", versionNumber: n + 1, branch: "lane" });
  });

  it("continued from an older version is saved on the branch's newest one", async () => {
    branchHolds(version("lane-2", 2, "Second"), laneV1, mainV4);
    serviceHeadIs("lane-2", 2);
    await store().loadForEdit("wf-1", "lane", 1);
    expect(title()).toBe("Saved on the lane");

    store().updateIrNode("fetch", { name: "Edited" });
    expect(await store().saveDeployedEdits()).toMatchObject({ kind: "committed" });
  });
});

describe("an editor stuck on the version its branch was cut from", () => {
  it("gets out by Rebase onto latest, with the branch's own save and the edits both kept", async () => {
    branchHolds(laneV1, mainV4);
    serviceHeadIs("lane-1", 1);
    const edited = docOf("As on main", "b");
    const both = docOf("Saved on the lane", "b");
    vi.mocked(api.composeMerge).mockResolvedValue({ merged: both, conflicts: [] });
    await store().loadForEdit("wf-1", "lane");
    store().resumeDraftIr(edited, store().editOpenedBefore!);

    expect(await store().saveDeployedEdits()).toEqual({ kind: "moved" });
    expect(await store().rebaseOntoHead()).toEqual({ kind: "committed", versionNumber: 2, branch: "lane" });
    expect(api.composeMerge).toHaveBeenCalledWith(mainV4.workflow_json, edited, laneV1.workflow_json);
    expect(vi.mocked(api.commitVersion).mock.lastCall![1]).toMatchObject({ workflow_json: both, base_version_id: "lane-1" });
    expect(store()).toMatchObject({ branchMoved: null, dirty: false });
  });

  it("is told apart from one that opened the right version all along", async () => {
    branchHolds(version("lane-6", 6, "Sixth"), mainV4);
    await store().loadForEdit("wf-1", "lane");
    expect(store().editOpenedBefore).toBeNull();
  });
});

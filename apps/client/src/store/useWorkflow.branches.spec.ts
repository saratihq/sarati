import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { useCanvasHistory } from "@/lib/useCanvasHistory";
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

describe("the undo history around a colleague's version", () => {
  const pair = (one: string, two: string, y = 0) => ({
    ...docOf(one),
    nodes: [
      ...docOf(one).nodes,
      { id: "send", name: two, node_type: "orchestr:code", parameters: {}, position: { x: 300, y } },
    ],
  });
  const toolbar = () => renderHook(() => useCanvasHistory()).result.current;
  const names = () => (store().workflowJson as ReturnType<typeof docOf>).nodes.map((n) => n.name);
  const saves = () => vi.mocked(api.commitVersion).mock.calls.map(([, sent]) => sent.workflow_json);
  const rename = (id: string, name: string) => {
    store().updateIrNode(id, { name });
    vi.advanceTimersByTime(400);
  };
  const v1 = { ...version("main-1", 1, ""), workflow_json: pair("One", "Two") };
  const bens = { ...version("main-2", 2, ""), workflow_json: pair("One", "Ben's", 120) };

  beforeEach(async () => {
    vi.useFakeTimers();
    branchHolds(v1);
    await store().loadForEdit("wf-1");
  });
  afterEach(() => vi.useRealTimers());

  it("starts at the merged version after a rebase, so neither Undo nor Redo takes the colleague's change out", async () => {
    rename("fetch", "Ada's");
    rename("fetch", "Ada's second");
    store().undo();
    expect(toolbar()).toMatchObject({ canUndo: true, canRedo: true });
    branchHolds(bens, v1);
    serviceHeadIs("main-2", 2);
    const merged = pair("Ada's", "Ben's", 120);
    vi.mocked(api.composeMerge).mockResolvedValue({ merged, conflicts: [] });
    expect(await store().saveDeployedEdits()).toEqual({ kind: "moved" });
    expect(await store().rebaseOntoHead()).toMatchObject({ kind: "committed", versionNumber: 3 });
    vi.advanceTimersByTime(400);

    expect(toolbar()).toMatchObject({ canUndo: false, canRedo: false });
    store().undo();
    store().redo();
    expect(store().workflowJson).toEqual(merged);

    rename("fetch", "Ada's third");
    store().undo();
    expect(store().workflowJson).toEqual(merged);
  });

  it("keeps the step before Continue draft: undone, the newer version is back, and saving the draft still asks to merge", async () => {
    branchHolds(bens, v1);
    serviceHeadIs("main-2", 2);
    await store().loadForEdit("wf-1");
    store().resumeDraftIr(pair("Ada's", "Two"), { versionId: v1.id, ir: v1.workflow_json });
    vi.advanceTimersByTime(400);

    store().undo();
    expect(names()).toEqual(["One", "Ben's"]);
    store().redo();
    expect(names()).toEqual(["Ada's", "Two"]);
    expect(await store().saveDeployedEdits()).toEqual({ kind: "moved" });
    expect(saves()).toHaveLength(1);
  });
});

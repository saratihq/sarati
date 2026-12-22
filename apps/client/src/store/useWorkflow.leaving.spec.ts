import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { toast } from "@/lib/toast";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getWorkflow: vi.fn(),
  listVersions: vi.fn(),
  commitVersion: vi.fn(),
  composeMerge: vi.fn(),
  deployWorkflow: vi.fn(),
  patchWorkflowLayout: vi.fn(),
}));

const docOf = (name: string, title = "Fetch") => ({
  version: "1",
  name,
  nodes: [{ id: "fetch", name: title, node_type: "orchestr:code", parameters: {}, position: { x: 0, y: 0 } }],
  edges: [],
});
type Doc = ReturnType<typeof docOf>;
const heads: Record<string, api.WorkflowVersionSummary[]> = {};
const store = () => useWorkflow.getState();
const open = (id: string, fromVersion?: number) => store().loadForEdit(id, "main", fromVersion);
const rename = (name: string) => store().updateIrNode("fetch", { name });
const moved = new api.ApiError("moved", 409, "branch_moved", {
  code: "branch_moved",
  current_head_version_id: "a-9",
  current_head_version_number: 9,
  base_version_id: "a-1",
});

/** A save of "Orders" the service has not answered yet, sent from the editor that is open. */
function heldSave() {
  const answer = Promise.withResolvers<api.WorkflowVersionSummary>();
  vi.mocked(api.commitVersion).mockReturnValueOnce(answer.promise);
  const saved = store().saveDeployedEdits();
  const sent = vi.mocked(api.commitVersion).mock.lastCall![1].workflow_json as Doc;
  return {
    saved,
    goesThrough: () => answer.resolve({ id: "a-2", version_number: 2, workflow_json: sent }),
    fails: (e: unknown) => answer.reject(e),
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  heads.a = [{ id: "a-1", version_number: 1, workflow_json: docOf("Orders") }];
  // The same document as "Orders", as a copy of it is, so one saved edit could pass for the other's.
  heads.b = [1, 2, 3].map((n) => ({ id: `b-${n}`, version_number: n, workflow_json: docOf("Copy") }));
  vi.mocked(api.getWorkflow).mockImplementation(async (id) => ({ name: id === "a" ? "Orders" : "Copy" }) as api.WorkflowDetailResponse);
  vi.mocked(api.listVersions).mockImplementation(async (id) => ({ workflow_id: id, versions: heads[id]! }));
  vi.mocked(api.patchWorkflowLayout).mockResolvedValue({ updated: 1 });
  store().reset();
  await open("a");
  rename("Fetch orders");
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
});

describe("a save answered after its editor was left", () => {
  it("leaves the other workflow open by then alone: its base, its unsaved edit, and what it is measured against", async () => {
    const save = heldSave();
    store().reset();
    await open("b", 2);
    rename("Fetch orders");
    const before = store();
    save.goesThrough();

    expect(await save.saved).toEqual({ kind: "left" });
    expect(store()).toBe(before);
    expect(store()).toMatchObject({ workflowId: "b", baseVersionId: "b-3", dirty: true, editFromVersion: 2 });
    expect(vi.mocked(toast.success).mock.calls).toEqual([['v2 of "Orders" saved on Sarati', expect.any(String)]]);
  });

  it("does not make the same workflow, opened again before it, pass for saved", async () => {
    const save = heldSave();
    store().reset();
    await open("a");
    rename("Fetch orders");
    save.goesThrough();
    await save.saved;

    // The newer version is not what this editor was opened on, so its own save is checked against that.
    expect(store()).toMatchObject({ baseVersionId: "a-1", dirty: true });
  });

  it("stores the steps moved in it on the version it made", async () => {
    const save = heldSave();
    store().updateNodePositions({ fetch: { x: 40, y: 80 } });
    vi.runAllTimers();
    vi.mocked(api.patchWorkflowLayout).mockClear();
    store().reset();
    await open("b");
    store().updateNodePositions({ fetch: { x: 5, y: 5 } });
    save.goesThrough();
    await save.saved;
    vi.runAllTimers();

    expect(vi.mocked(api.patchWorkflowLayout).mock.calls).toEqual([
      ["b", "main", { fetch: { x: 5, y: 5 } }],
      ["a", "main", { fetch: { x: 40, y: 80 } }],
    ]);
  });

  it.each([
    ["fails", new Error("The service is unreachable."), "The service is unreachable."],
    ["finds a newer version", moved, "Someone saved a newer version while you were editing."],
  ])("says which workflow it did not save when it %s, on no other's canvas", async (_, refusal, why) => {
    const save = heldSave();
    store().reset();
    await open("b");
    const before = store();
    save.fails(refusal);

    expect(await save.saved).toEqual({ kind: "left" });
    expect(store()).toBe(before);
    expect(vi.mocked(toast.error).mock.calls).toEqual([['Couldn\'t save "Orders"', why]]);
  });

  it("puts no rebased document on another workflow's canvas", async () => {
    const save = heldSave();
    save.fails(moved);
    expect(await save.saved).toEqual({ kind: "moved" });
    const merge = Promise.withResolvers<Awaited<ReturnType<typeof api.composeMerge>>>();
    vi.mocked(api.composeMerge).mockReturnValueOnce(merge.promise);
    const rebased = store().rebaseOntoHead();
    await vi.waitFor(() => expect(api.composeMerge).toHaveBeenCalled());
    store().reset();
    await open("b");
    const before = store();
    merge.resolve({ merged: docOf("Orders", "Merged"), conflicts: [] });

    expect(await rebased).toEqual({ kind: "left" });
    expect(store()).toBe(before);
    expect(api.commitVersion).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls).toEqual([['Couldn\'t save "Orders"', expect.any(String)]]);
  });
});

describe("a workflow created after its page was left", () => {
  it.each([
    ["is", true],
    ["is not", false],
  ])("does not touch the editor open by then when it %s created", async (_, works) => {
    store().reset();
    useWorkflow.setState({ workflowJson: docOf("Fresh") });
    const answer = Promise.withResolvers<api.DeployResult>();
    vi.mocked(api.deployWorkflow).mockReturnValueOnce(answer.promise);
    const created = store().deploy();
    store().reset();
    await open("b");
    if (works) answer.resolve({ workflow_id: "new", workflow_url: "", name: "Fresh", version_number: 1, activated: true });
    else answer.reject(new Error("The service is unreachable."));

    expect(await created).toEqual({ created: works, left: true });
    expect(store()).toMatchObject({ workflowId: "b", workflowName: "Copy", isLoading: false, step: "preview", stripReady: true, error: null });
    if (!works) expect(vi.mocked(toast.error).mock.calls).toEqual([['Couldn\'t create "Fresh"', "The service is unreachable."]]);
  });
});

describe("a workflow that opens slowly", () => {
  it("does not replace the one opened after it", async () => {
    const slow = Promise.withResolvers<api.WorkflowDetailResponse>();
    vi.mocked(api.getWorkflow).mockReturnValueOnce(slow.promise);
    store().reset();
    const opened = open("a");
    store().reset();
    await open("b");
    slow.resolve({ name: "Orders" } as api.WorkflowDetailResponse);

    expect(await opened).toBe(false);
    expect(store()).toMatchObject({ workflowId: "b", workflowName: "Copy" });
  });
});

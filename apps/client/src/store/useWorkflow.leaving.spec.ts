import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as autosave from "@/lib/useDraftAutosave";
import { draftKeyOf, loadDrafts, saveDraft } from "@/lib/drafts";
import * as localSession from "@/lib/localSession";
import { LOCAL_SESSION_COOKIE } from "@/lib/localSession";
import { toast } from "@/lib/toast";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), errorAcrossPages: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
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

/** The draft of the editor on screen, and what became of it. */
const itsDraft = (fate: autosave.DraftFate) => {
  const own = { flush: vi.fn(), adopt: vi.fn(), drop: vi.fn(), rebase: vi.fn(), savedAs: vi.fn(), fate: () => fate };
  vi.spyOn(autosave, "draftOnScreen").mockReturnValueOnce(own);
  return own;
};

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
    const own = itsDraft("kept");
    const save = heldSave();
    store().reset();
    await open("b");
    const before = store();
    save.fails(refusal);

    expect(await save.saved).toEqual({ kind: "left" });
    expect(store()).toBe(before);
    expect(vi.mocked(toast.error).mock.calls).toEqual([['Couldn\'t save "Orders"', `${why} Your edits are kept as a draft.`]]);
    expect(own.drop).not.toHaveBeenCalled();
  });

  it.each([
    ["the browser refused", "refused", " This browser couldn't keep a draft of your edits."],
    ["you dropped since", "none", ""],
  ] as const)("promises no draft that %s", async (_, fate, said) => {
    itsDraft(fate);
    const save = heldSave();
    store().reset();
    save.fails(new Error("The service is unreachable."));
    await save.saved;

    expect(vi.mocked(toast.error).mock.calls).toEqual([['Couldn\'t save "Orders"', `The service is unreachable.${said}`]]);
  });

  it.each([false, true])("drops the draft that leaving kept of what it saved, whoever asked for it (nothing new: %s)", async (nothingNew) => {
    const own = itsDraft("kept");
    const answer = Promise.withResolvers<api.WorkflowVersionSummary>();
    vi.mocked(api.commitVersion).mockReturnValueOnce(answer.promise);
    const saved = store().saveDeployedEdits();
    store().reset();
    answer.resolve({ id: "a-2", version_number: 2, workflow_json: docOf("Orders", "Fetch orders"), no_changes: nothingNew });
    await saved;

    expect(own.drop.mock.calls).toEqual([[docOf("Orders", "Fetch orders")]]);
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
    expect(api.composeMerge).toHaveBeenCalledTimes(1);
    expect(api.commitVersion).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls).toEqual([['Couldn\'t save "Orders"', expect.any(String)]]);
  });

  it("asks for no merge of two workflows when it was left before the latest version was read", async () => {
    const save = heldSave();
    save.fails(moved);
    await save.saved;
    const read = Promise.withResolvers<Awaited<ReturnType<typeof api.listVersions>>>();
    vi.mocked(api.listVersions).mockReturnValueOnce(read.promise);
    const rebased = store().rebaseOntoHead();
    store().reset();
    await open("b");
    read.resolve({ workflow_id: "a", versions: heads.a! });

    expect(await rebased).toEqual({ kind: "left" });
    expect(api.composeMerge).not.toHaveBeenCalled();
    expect(vi.mocked(toast.error).mock.calls).toEqual([['Couldn\'t save "Orders"', expect.stringContaining("You left before your edits")]]);
  });
});

describe("a session that ends during a save", () => {
  const signedOut = new api.ApiError("This session has ended", 401, "session_ended");
  const told = () => vi.mocked(toast.errorAcrossPages).mock.calls;
  const lost = [["Your edits weren't saved", expect.stringContaining("Your draft is kept on this device")]];
  afterEach(() => void (document.cookie = `${LOCAL_SESSION_COOKIE}=; Path=/; Max-Age=0`));

  it.each([
    ["in the editor", () => undefined, { kind: "failed", message: "This session has ended" }],
    ["somewhere else by then", () => store().reset(), { kind: "left" }],
  ])("is told where it takes the person, %s", async (_, meanwhile, outcome) => {
    itsDraft("kept");
    const save = heldSave();
    meanwhile();
    save.fails(signedOut);

    expect(await save.saved).toEqual(outcome);
    expect(told()).toEqual(lost);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["the browser refused", "refused", ", and this browser couldn't keep a draft of them."],
    ["is not there", "none", "."],
  ] as const)("promises no draft that %s", async (_, fate, said) => {
    itsDraft(fate);
    const save = heldSave();
    save.fails(signedOut);
    await save.saved;

    expect(told()).toEqual([["Your edits weren't saved", `You were signed out before the save went through${said}`]]);
  });

  it("is told for a workflow being created too", async () => {
    itsDraft("kept");
    vi.mocked(api.deployWorkflow).mockRejectedValueOnce(signedOut);
    expect(await store().deploy()).toEqual({ left: false });
    expect(told()).toEqual(lost);
  });

  it("is not blamed on a 401 that left it standing", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=held; Path=/`;
    const save = heldSave();
    save.fails(new api.ApiError("Couldn't set up your account", 401, "provisioning_failed"));
    await save.saved;
    expect(told()).toEqual([]);
    expect(vi.mocked(toast.error).mock.calls).toEqual([["Couldn't save your edits", "Couldn't set up your account"]]);
  });
});

describe("a stored draft resumed after a newer version", () => {
  it("is saved against the version it was edited from, and merged from that version's document", async () => {
    const base = { versionId: "a-0", ir: docOf("Orders", "Older") };
    store().resumeDraftIr(docOf("Orders", "Mine"), base);
    expect(store()).toMatchObject({ baseVersionId: "a-0", dirty: true });
    const save = heldSave();
    expect(vi.mocked(api.commitVersion).mock.lastCall![1].base_version_id).toBe("a-0");
    save.fails(moved);
    await save.saved;
    vi.mocked(api.composeMerge).mockResolvedValueOnce({ merged: docOf("Orders", "Both"), conflicts: [] });
    vi.mocked(api.commitVersion).mockResolvedValueOnce({ id: "a-2", version_number: 2 } as api.WorkflowVersionSummary);
    await store().rebaseOntoHead();

    expect(api.composeMerge).toHaveBeenCalledWith(base.ir, docOf("Orders", "Mine"), docOf("Orders"));
  });
});

describe("a workflow created after its page was left", () => {
  it.each([
    ["is", true],
    ["is not", false],
  ])("does not touch the editor open by then when it %s created", async (_, works) => {
    store().reset();
    useWorkflow.setState({ workflowJson: docOf("Fresh") });
    const own = itsDraft("kept");
    const answer = Promise.withResolvers<api.DeployResult>();
    vi.mocked(api.deployWorkflow).mockReturnValueOnce(answer.promise);
    const created = store().deploy();
    store().reset();
    await open("b");
    if (works) answer.resolve({ workflow_id: "new", workflow_url: "", name: "Fresh", version_number: 1, activated: true });
    else answer.reject(new Error("The service is unreachable."));

    expect(await created).toEqual({ left: true });
    expect(store()).toMatchObject({ workflowId: "b", workflowName: "Copy", isLoading: false, step: "preview", stripReady: true, error: null });
    expect(own.savedAs.mock.calls).toEqual(works ? [["new", docOf("Fresh"), new Date().toISOString()]] : []);
    if (!works) expect(vi.mocked(toast.error).mock.calls).toEqual([['Couldn\'t save "Fresh"', "The service is unreachable. Your edits are kept as a draft."]]);
  });
});

describe("a workflow that doesn't open", () => {
  it.each([
    ["the service has no such workflow for you", new api.ApiError("Workflow a not found", 404), true],
    ["nothing answers for the service", new api.ApiError("Application not found", 404), false],
    ["your session ended", new api.ApiError("This session has ended", 401, "session_ended"), false],
    ["the service failed", new api.ApiError("Internal server error", 500), false],
    ["there is no connection", new Error("Can't reach the Sarati server."), false],
  ])("is gone only when that is the service's answer: %s", async (_, refusal, gone) => {
    vi.mocked(api.getWorkflow).mockRejectedValueOnce(refusal);
    const reason = gone ? "It may have been deleted, or you don't have access." : refusal.message;
    expect(await open("a")).toEqual({ kind: "failed", gone, reason, retry: !gone });
  });

  it.each([
    ["it has no saved version", [], undefined, 'It has no saved version on "main" yet.'],
    ["the version asked for isn't there", [1], 7, 'v7 doesn\'t exist on "main".'],
    ["the version holds no steps", [1], 1, "This version holds no steps the editor can show."],
  ])("offers no second try when %s", async (_, versions, from, reason) => {
    vi.mocked(api.listVersions).mockResolvedValueOnce({
      workflow_id: "a",
      versions: versions.map((n) => ({ id: `v${n}`, version_number: n, workflow_json: null })),
    } as unknown as Awaited<ReturnType<typeof api.listVersions>>);
    expect(await open("a", from)).toEqual({ kind: "failed", gone: false, reason, retry: false });
  });
});

describe("a workflow deleted from here", () => {
  it("takes its drafts with it, and no other's", () => {
    vi.spyOn(localSession, "localSessionUserId").mockReturnValue("user_1");
    const keep = (id: string) => saveDraft("user_1", draftKeyOf("user_1", id, "x"), { ir: docOf(id), name: id, savedAt: "2026-10-01T09:00:00.000Z" });
    for (const id of ["a", "a@lane", "b"]) keep(id);
    store().forgetWorkflow("a");

    expect(["a", "a@lane", "b"].map((id) => loadDrafts("user_1", id).length)).toEqual([0, 0, 1]);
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

    expect(await opened).toMatchObject({ kind: "failed", gone: false });
    expect(store()).toMatchObject({ workflowId: "b", workflowName: "Copy" });
  });
});

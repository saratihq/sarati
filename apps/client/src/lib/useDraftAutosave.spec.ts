import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draftKeyOf, dropEveryDraft, loadDrafts, saveDraft } from "@/lib/drafts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { toast } from "@/lib/toast";
import { draftOnScreen, useDraftAutosave } from "@/lib/useDraftAutosave";

vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn() } }));

const docOf = (title: string) => ({ nodes: [{ id: "fetch", name: title }], edges: [] });
const edited = (title: string, workflowId: string | null = "wf_1") => ({
  userId: "user_1",
  workflowId,
  ir: docOf(title),
  name: "Orders",
  enabled: true,
});
const openEditor = (props: Parameters<typeof useDraftAutosave>[0]) => renderHook(useDraftAutosave, { initialProps: props });
const titles = (workflowId: string | null = "wf_1") => loadDrafts("user_1", workflowId).map((d) => (d.ir as ReturnType<typeof docOf>).nodes[0]!.name);
const storageIsFull = () =>
  vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
});
afterEach(() => vi.useRealTimers());

describe("an editor's own draft", () => {
  it("goes with the last unsaved edit, and leaves another tab's alone", () => {
    saveDraft("user_1", draftKeyOf("user_1", "wf_1", "other"), { ir: docOf("Theirs"), name: "Orders", savedAt: "2026-10-01T09:00:00.000Z" });
    const { rerender, unmount } = openEditor(edited("Mine"));
    vi.advanceTimersByTime(800);
    expect(titles()).toEqual(["Mine", "Theirs"]);

    rerender({ ...edited("Saved"), enabled: false });
    expect(titles()).toEqual(["Theirs"]);
    unmount();
    expect(titles()).toEqual(["Theirs"]);
  });

  it("stays when its page goes on to another workflow and comes back, until the person is asked", () => {
    const { rerender } = openEditor(edited("On the first"));
    rerender({ ...edited("Clean", "wf_2"), enabled: false });
    rerender({ ...edited("Clean"), enabled: false });
    expect(titles()).toEqual(["On the first"]);
  });

  it("of a new workflow goes once that exists; what is edited since is the workflow's", () => {
    const { rerender, unmount } = openEditor(edited("Sent", null));
    vi.advanceTimersByTime(800);
    expect(titles(null)).toEqual(["Sent"]);

    rerender({ ...edited("Sent", "wf_1"), enabled: false });
    expect([titles(null), titles()]).toEqual([[], []]);
    rerender(edited("Edited since"));
    unmount();
    expect([titles(null), titles()]).toEqual([[], ["Edited since"]]);
  });
});

describe("the time of a draft", () => {
  const THEN = "2026-10-01T09:00:00.000Z";
  const times = (workflowId: string | null) => loadDrafts("user_1", workflowId).map((d) => d.savedAt);
  const resumed = (workflowId: string | null) => {
    const view = openEditor(edited("As it was", workflowId));
    view.result.current.adopt({ key: "old", ir: docOf("As it was"), name: "Orders", savedAt: THEN });
    vi.advanceTimersByTime(800);
    return view;
  };

  it("stays that of its last change while a new workflow is only looked at, a card moved included", () => {
    const { rerender, unmount } = resumed(null);
    const moved = { ...docOf("As it was"), nodes: [{ id: "fetch", name: "As it was", position: { x: 9, y: 9 } }] };
    rerender({ ...edited("As it was", null), ir: moved });
    unmount();
    expect(times(null)).toEqual([THEN]);
    expect(loadDrafts("user_1", null)[0]!.ir).toEqual(moved);
  });

  it.each([
    ["a step", { ir: docOf("Changed") }],
    ["the name", { name: "Late orders" }],
  ])("is now once %s changed", (_, change) => {
    const { rerender } = resumed(null);
    rerender({ ...edited("As it was", null), ...change });
    vi.advanceTimersByTime(800);
    expect(times(null)).toEqual([new Date().toISOString()]);
  });

  it("of a saved workflow is when it was kept, which says whether a save took it", () => {
    resumed("wf_1").unmount();
    expect(times("wf_1")).toEqual([new Date().toISOString()]);
  });
});

describe("an editor still open in another tab when its person signs out", () => {
  const signIn = (sub: string) => writeLocalSession(`h.${btoa(JSON.stringify({ sub })).replace(/=+$/, "")}.s`, new Date(Date.now() + 3_600_000).toISOString());
  const signOutOnPurpose = () => {
    clearLocalSession();
    dropEveryDraft("user_1");
  };

  beforeEach(() => signIn("user_1"));
  afterEach(clearLocalSession);

  it("doesn't write its draft back once they agreed to lose it, however it is left", () => {
    const { rerender, unmount } = openEditor(edited("Agreed to lose"));
    vi.advanceTimersByTime(800);
    signOutOnPurpose();
    window.dispatchEvent(new Event("pagehide"));
    rerender(edited("Typed since"));
    vi.advanceTimersByTime(800);
    unmount();
    expect(titles()).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("nor when another account signs in here next", () => {
    const { unmount } = openEditor(edited("Agreed to lose"));
    signOutOnPurpose();
    signIn("user_2");
    unmount();
    expect(titles()).toEqual([]);
  });

  it("keeps its draft when the session ended by itself, though they once signed out here", () => {
    signOutOnPurpose();
    vi.advanceTimersByTime(60_000);
    signIn("user_1");
    const { unmount } = openEditor(edited("Kept"));
    clearLocalSession();
    unmount();
    expect(titles()).toEqual(["Kept"]);
  });

  it("nor while the cookie still reads signed in, or once the same person is back from another tab", () => {
    const { rerender, unmount } = openEditor(edited("Agreed to lose"));
    vi.advanceTimersByTime(800);
    dropEveryDraft("user_1");
    window.dispatchEvent(new Event("pagehide"));
    clearLocalSession();
    signIn("user_1");
    rerender(edited("Typed since"));
    vi.advanceTimersByTime(800);
    unmount();
    expect(titles()).toEqual([]);
  });

  it("keeps its draft after a sign-out that never was: somebody else's, or the browser's storage cleared", () => {
    signOutOnPurpose();
    vi.advanceTimersByTime(60_000);
    signIn("user_1");
    const { rerender, unmount } = openEditor(edited("Kept"));
    dropEveryDraft("user_2");
    window.localStorage.clear();
    rerender(edited("Kept since"));
    unmount();
    expect(titles()).toEqual(["Kept since"]);
  });
});

describe("a draft kept while a save was under way", () => {
  const [v1, v2] = ["v1", "v2"].map((versionId) => ({ versionId, ir: docOf(versionId) }));
  const bases = () => loadDrafts("user_1", "wf_1").map((d) => d.base?.versionId);

  it("goes on from the version that save made, and leaves another tab's alone", () => {
    saveDraft("user_1", draftKeyOf("user_1", "wf_1", "other"), { ir: docOf("Theirs"), name: "Orders", savedAt: "2099-01-01T00:00:00.000Z", base: v1 });
    const sentAt = new Date().toISOString();
    const { unmount } = openEditor({ ...edited("Typed since"), base: v1 });
    const own = draftOnScreen()!;
    vi.advanceTimersByTime(800);
    unmount();
    own.rebase(v2!, sentAt);
    expect(titles()).toEqual(["Theirs", "Typed since"]);
    expect(bases()).toEqual(["v1", "v2"]);
  });

  it("stays on the version it was made on when it is from before that save, which it would undo", () => {
    const { rerender, unmount } = openEditor({ ...edited("Before"), base: v1 });
    const own = draftOnScreen()!;
    vi.advanceTimersByTime(801);
    const sentAt = new Date().toISOString();
    const room = storageIsFull();
    rerender({ ...edited("Typed since"), base: v1 });
    unmount();
    room.mockRestore();
    own.rebase(v2!, sentAt);
    expect([titles(), bases()]).toEqual([["Before"], ["v1"]]);
  });

  it("is not brought back once it is gone", () => {
    const { unmount } = openEditor({ ...edited("Mine"), base: v1 });
    const own = draftOnScreen()!;
    unmount();
    window.localStorage.clear();
    own.rebase(v2!, "2026-01-01T00:00:00.000Z");
    expect(titles()).toEqual([]);
  });
});

describe("what became of an editor's draft", () => {
  it("is kept: written there and then while the editor is open, and still there once it closed", () => {
    const { unmount } = openEditor(edited("Not autosaved yet"));
    const own = draftOnScreen()!;
    expect(titles()).toEqual([]);
    expect(own.fate()).toBe("kept");
    expect(titles()).toEqual(["Not autosaved yet"]);
    unmount();
    expect(draftOnScreen()).toBeNull();
    expect(own.fate()).toBe("kept");
  });

  it("is refused though an older one of it is stored, and says nothing of another editor's", () => {
    const first = openEditor(edited("Kept", "wf_2"));
    const kept = draftOnScreen()!;
    first.unmount();
    const { rerender, unmount } = openEditor(edited("Older"));
    vi.advanceTimersByTime(800);
    const own = draftOnScreen()!;
    const room = storageIsFull();
    rerender(edited("Newer"));
    unmount();

    expect([own.fate(), kept.fate()]).toEqual(["refused", "kept"]);
    room.mockRestore();
    openEditor(edited("Third", "wf_3")).unmount();
    expect([own.fate(), kept.fate()]).toEqual(["refused", "kept"]);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("is none once the person dropped it, and is not written back", () => {
    const { unmount } = openEditor(edited("Mine"));
    const own = draftOnScreen()!;
    unmount();
    window.localStorage.clear();
    expect(own.fate()).toBe("none");
    expect(titles()).toEqual([]);
  });
});

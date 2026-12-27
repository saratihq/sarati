import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import { draftKeyOf, loadDrafts, saveDraft } from "@/lib/drafts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { signOut } from "@/lib/signOut";
import { useDraftAutosave } from "@/lib/useDraftAutosave";
import { useNewWorkflowDrafts } from "@/lib/useNewWorkflowDrafts";
import { useComposer } from "@/store/useComposer";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), errorAcrossPages: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/useSessionUserId", () => ({ useSessionUserId: () => "u1" }));
vi.mock("@/api/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof agent>()),
  composerClear: vi.fn(),
  composerAttach: vi.fn(),
  composerStream: vi.fn(),
  refreshSessionToken: vi.fn(),
}));
vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof api>()), deployWorkflow: vi.fn(), signOut: vi.fn() }));

const composerClear = vi.mocked(agent.composerClear);
const LEADS = "0f0f0f0f-0000-4000-8000-000000000001";
const THEN = "2026-10-01T09:00:00.000Z";
const docOf = (title: string) => ({ name: "Leads", nodes: [{ id: "fetch", name: title }], edges: [] });
const keep = (id = LEADS, title = "First", over: object = {}) =>
  saveDraft("u1", draftKeyOf("u1", null, `kept-${id}-${title}`), { id, ir: docOf(title), name: "Leads", savedAt: THEN, ...over });
const stepOf = ({ ir }: { ir: Record<string, unknown> }) => (ir.nodes as { name: string }[])[0]!.name;
const stored = () => loadDrafts("u1", null).map(stepOf);

/** A tab that goes on with the draft, as the compose page does. */
function tab(title = "First") {
  const props = (name: string) => ({ userId: "u1", workflowId: null, ir: docOf(name), name: "Leads", enabled: true, id: LEADS });
  const view = renderHook(useDraftAutosave, { initialProps: props(title) });
  const kept = loadDrafts("u1", null)[0];
  if (kept) view.result.current.adopt(kept);
  vi.advanceTimersByTime(800);
  return {
    change: (to: string) => {
      vi.advanceTimersByTime(60_000);
      view.rerender(props(to));
      vi.advanceTimersByTime(800);
    },
    close: () => view.unmount(),
    /** What a save of `title` from this tab does with the draft, once it is answered. */
    saved: (title: string, as: string) => act(() => view.result.current.savedAs(as, docOf(title), new Date().toISOString())),
  };
}
const dashboard = () => renderHook(useNewWorkflowDrafts);
const save = async (doc: Record<string, unknown>, as: string) => {
  useWorkflow.setState({ workflowJson: doc, templateSlug: null });
  vi.mocked(api.deployWorkflow).mockResolvedValueOnce({ workflow_id: as, workflow_url: "", name: "Leads", version_number: 1, activated: true });
  await act(() => useWorkflow.getState().deploy());
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  useComposer.getState().reset();
  useWorkflow.getState().reset();
  writeLocalSession(`h.${btoa(JSON.stringify({ sub: "u1" })).replace(/=+$/, "")}.s`, new Date(Date.now() + 3_600_000).toISOString());
  composerClear.mockResolvedValue({ cleared: true });
  vi.mocked(agent.composerAttach).mockImplementation(async function* () {});
  vi.mocked(agent.composerStream).mockImplementation(async function* () {});
});
afterEach(() => {
  vi.useRealTimers();
  clearLocalSession();
});

describe("one draft open in two tabs", () => {
  it("is listed as it was last changed, though the older tab closes last, and its other state beside it", () => {
    keep();
    const older = tab();
    const newer = tab();
    newer.change("Second");
    newer.close();
    vi.advanceTimersByTime(60_000);
    older.close();

    const { result } = dashboard();
    expect(result.current.drafts.map(stepOf)).toEqual(["Second", "First"]);
    expect(result.current.drafts[1]!.savedAt).toBe(THEN);

    act(() => result.current.remove(result.current.drafts[0]!));
    expect(result.current.drafts.map(stepOf)).toEqual(["First"]);
    expect(stored()).toEqual(["First"]);
    expect(composerClear).not.toHaveBeenCalled();
    act(() => result.current.remove(result.current.drafts[0]!));
    expect(stored()).toEqual([]);
    expect(composerClear).toHaveBeenCalledExactlyOnceWith({ scratch: true, draftId: LEADS });
  });

  it("is one line where both left it the same", () => {
    keep();
    const older = tab();
    tab().close();
    older.close();
    expect(stored()).toHaveLength(2);
    const { result } = dashboard();
    expect(result.current.drafts).toHaveLength(1);
    act(() => result.current.remove(result.current.drafts[0]!));
    expect(stored()).toEqual([]);
  });

  it("is no draft any more once saved in one of them, unless the other is changed after that", async () => {
    keep();
    const other = tab();
    const saving = tab();
    saving.change("Second");
    vi.advanceTimersByTime(1000);
    await save(docOf("Second"), "wf-9");
    saving.close();
    expect(stored()).toEqual([]);
    other.close();
    expect(stored()).toEqual([]);

    const again = tab();
    vi.advanceTimersByTime(1000);
    await save(docOf("First"), "wf-10");
    again.change("Third");
    again.close();
    expect(stored()).toEqual(["Third"]);
  });

  it.each([["closed", true], ["still open", false]])("stays with what another tab, %s, added when the older state is saved", (_, closed) => {
    keep();
    const older = tab();
    const newer = tab();
    newer.change("Five more steps");
    if (closed) newer.close();
    vi.advanceTimersByTime(1000);
    older.saved("First", "wf-9");
    older.close();
    expect(stored()).toEqual(["Five more steps"]);
    if (!closed) newer.close();
    const { result } = dashboard();
    expect(result.current.drafts.map(stepOf)).toEqual(["Five more steps"]);
  });

  it("stays with what each of two tabs added when the newer of the two is saved", () => {
    keep();
    const [one, two] = [tab(), tab()];
    one.change("Slack");
    two.change("Sheets");
    one.close();
    two.saved("Sheets", "wf-9");
    two.close();
    expect(stored()).toEqual(["Slack"]);
  });

  it("is no draft any more in a tab that opened it halfway to what was saved, or came to the same by itself", () => {
    keep();
    const saving = tab();
    saving.change("Halfway");
    const looking = tab("Halfway");
    const same = tab("Halfway");
    same.change("Saved");
    saving.change("Saved");
    saving.saved("Saved", "wf-9");
    for (const each of [saving, looking, same]) each.close();
    expect(stored()).toEqual([]);
  });

  it("doesn't come back from an open tab in the state its line was deleted in, and keeps its other line", () => {
    keep();
    const older = tab();
    const newer = tab();
    newer.change("Second");
    older.change("Third");
    const { result } = dashboard();
    expect(result.current.drafts.map(stepOf)).toEqual(["Third", "Second"]);
    act(() => result.current.remove(result.current.drafts[0]!));
    older.close();
    expect(stored()).toEqual(["Second"]);
    newer.close();
    expect(stored()).toEqual(["Second"]);
  });

  it("doesn't come back as it was before from an older tab once its only line is deleted", () => {
    keep();
    const older = tab();
    const newer = tab();
    newer.change("Second");
    const { result } = dashboard();
    act(() => result.current.remove(result.current.drafts[0]!));
    for (const each of [older, newer]) each.close();
    expect(stored()).toEqual([]);
  });

  it("isn't written back by a tab that still shows it once it is deleted", () => {
    keep();
    const open = tab();
    const { result } = dashboard();
    act(() => result.current.remove(result.current.drafts[0]!));
    open.close();
    expect(stored()).toEqual([]);
  });
});

describe("the chat about a workflow never saved", () => {
  const visit = async () => {
    const view = dashboard();
    await act(async () => {});
    return view;
  };

  it("is deleted on the next visit when it couldn't be with its draft, and then no more", async () => {
    keep();
    composerClear.mockRejectedValueOnce(new Error("down"));
    const { result, unmount } = await visit();
    act(() => result.current.remove(result.current.drafts[0]!));
    await act(async () => {});
    unmount();
    expect(composerClear).toHaveBeenCalledTimes(1);

    (await visit()).unmount();
    expect(composerClear.mock.calls).toEqual([[{ scratch: true, draftId: LEADS }], [{ scratch: true, draftId: LEADS }]]);
    await visit();
    expect(composerClear).toHaveBeenCalledTimes(2);
  });

  it("is deleted on the next visit when signing out didn't wait for it", async () => {
    keep();
    composerClear.mockReturnValueOnce(new Promise(() => undefined));
    const out = signOut("u1");
    await vi.advanceTimersByTimeAsync(2000);
    await out;
    expect(stored()).toEqual([]);
    await visit();
    expect(composerClear).toHaveBeenCalledTimes(2);
  });

  it("stays when its draft is back, and is left to the server after a month", async () => {
    keep();
    composerClear.mockRejectedValue(new Error("down"));
    const { result, unmount } = await visit();
    act(() => result.current.remove(result.current.drafts[0]!));
    await act(async () => {});
    unmount();
    composerClear.mockClear();
    keep();
    (await visit()).unmount();
    expect(composerClear).not.toHaveBeenCalled();

    const again = await visit();
    act(() => again.result.current.remove(again.result.current.drafts[0]!));
    await act(async () => {});
    again.unmount();
    composerClear.mockClear();
    vi.advanceTimersByTime(31 * 24 * 60 * 60_000);
    await visit();
    expect(composerClear).not.toHaveBeenCalled();
  });

  it("goes by its draft too once that is saved, also where its page was left meanwhile for the dashboard", async () => {
    keep();
    const page = tab();
    vi.advanceTimersByTime(1000);
    const answer = Promise.withResolvers<api.DeployResult>();
    useWorkflow.setState({ workflowJson: docOf("First") });
    vi.mocked(api.deployWorkflow).mockReturnValueOnce(answer.promise);
    const saving = useWorkflow.getState().deploy();
    page.close();
    useWorkflow.getState().reset();
    const { result } = dashboard();
    expect(result.current.drafts).toHaveLength(1);
    answer.resolve({ workflow_id: "wf-9", workflow_url: "", name: "Leads", version_number: 1, activated: true });
    await act(async () => expect(await saving).toEqual({ left: true }));
    expect(result.current.drafts).toEqual([]);

    await useComposer.getState().attach("wf-9");
    await useComposer.getState().send("Add Slack", "wf-9");
    expect(vi.mocked(agent.composerAttach).mock.lastCall![0]).toMatchObject({ workflowId: "wf-9", scratch: false, draftId: LEADS });
    expect(vi.mocked(agent.composerStream).mock.lastCall![0]).toMatchObject({ workflowId: "wf-9", draftId: LEADS });
    await useComposer.getState().attach("wf-other");
    expect(vi.mocked(agent.composerAttach).mock.lastCall![0].draftId).toBeUndefined();
  });
});

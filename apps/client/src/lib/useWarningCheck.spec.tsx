import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { irContentKey } from "@/lib/irCompare";
import { PAUSE_MS, useWarningCheck } from "@/lib/useWarningCheck";
import { NO_WARNINGS, shownAtSteps, tellWarnings, useStepWarnings } from "@/store/useStepWarnings";

vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof api>()), checkWorkflow: vi.fn() }));
const checkWorkflow = vi.mocked(api.checkWorkflow);

type Doc = Record<string, unknown> | null;
const docOf = (text: string, x = 0) => ({ name: "Report", nodes: [{ id: "say", name: "Say", parameters: { text }, position: { x, y: 0 } }], edges: [] });
const broken = (message: string): api.SaveWarning => ({ code: "broken_reference", message, node_id: "say" });
const shown = () => useStepWarnings.getState().byStep.get("say")?.map(({ message }) => message);
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const open = (doc: Doc, id: string | null = "wf-1") =>
  renderHook(({ ir, workflowId }) => useWarningCheck(workflowId, ir), { initialProps: { ir: doc, workflowId: id } });

beforeEach(() => {
  vi.useFakeTimers();
  checkWorkflow.mockReset();
  checkWorkflow.mockImplementation(async (_, doc) => ({ warnings: [broken(JSON.stringify(doc))] }));
  useStepWarnings.setState(NO_WARNINGS);
});
afterEach(() => void vi.useRealTimers());

describe("asking what a save would warn of", () => {
  it("asks once nothing has changed for a while, about the document as it is then", async () => {
    const { rerender } = open(docOf("a"));
    await wait(PAUSE_MS - 1);
    rerender({ ir: docOf("ab"), workflowId: "wf-1" });
    await wait(PAUSE_MS - 1);
    expect(checkWorkflow).not.toHaveBeenCalled();
    await wait(1);
    expect(checkWorkflow.mock.calls).toEqual([["wf-1", docOf("ab")]]);
    expect(shown()).toEqual([JSON.stringify(docOf("ab"))]);
  });

  it("asks without an id for a workflow that was never saved, and not at all while there is none", async () => {
    const { rerender } = open(null, null);
    await wait(PAUSE_MS);
    expect(checkWorkflow).not.toHaveBeenCalled();
    rerender({ ir: docOf("a"), workflowId: null });
    await wait(PAUSE_MS);
    expect(checkWorkflow.mock.calls).toEqual([[null, docOf("a")]]);
  });

  it("doesn't ask again when a step is only moved", async () => {
    const { rerender } = open(docOf("a"));
    await wait(PAUSE_MS);
    rerender({ ir: docOf("a", 300), workflowId: "wf-1" });
    await wait(PAUSE_MS);
    expect(checkWorkflow).toHaveBeenCalledOnce();
  });

  it("drops an answer about an older document, however late it comes", async () => {
    let late!: (answer: { warnings: api.SaveWarning[] }) => void;
    checkWorkflow.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    const { rerender } = open(docOf("old"));
    await wait(PAUSE_MS);
    rerender({ ir: docOf("new"), workflowId: "wf-1" });
    await act(async () => late({ warnings: [broken("of the old one")] }));
    expect(shown()).toBeUndefined();
    await wait(PAUSE_MS);
    expect(shown()).toEqual([JSON.stringify(docOf("new"))]);
  });

  it("asks again when the person comes back to the tab", async () => {
    open(docOf("a"));
    await wait(PAUSE_MS);
    checkWorkflow.mockResolvedValue({ warnings: [] });
    act(() => void window.dispatchEvent(new Event("focus")));
    await wait(PAUSE_MS);
    expect(checkWorkflow).toHaveBeenCalledTimes(2);
    expect(shown()).toBeUndefined();
  });

  it("shows nothing once a check failed, and leaves it to the save", async () => {
    const { rerender } = open(docOf("a"));
    await wait(PAUSE_MS);
    checkWorkflow.mockRejectedValueOnce(new Error("no connection"));
    rerender({ ir: docOf("b"), workflowId: "wf-1" });
    expect(shownAtSteps(docOf("b"))).toBe(false);
    await wait(PAUSE_MS);
    expect(shown()).toBeUndefined();
    expect(shownAtSteps(docOf("b"))).toBe(false);
  });

  it("leaves the last warnings standing when it asked too often, and the new document to the save", async () => {
    const { rerender } = open(docOf("a"));
    await wait(PAUSE_MS);
    checkWorkflow.mockRejectedValueOnce(new api.ApiError("Too many requests", 429));
    rerender({ ir: docOf("b"), workflowId: "wf-1" });
    await wait(PAUSE_MS);
    expect(shown()).toEqual([JSON.stringify(docOf("a"))]);
    expect(shownAtSteps(docOf("b"))).toBe(false);
  });

  it("leaves what is known of the same document, from a save too, when asking again fails", async () => {
    open(docOf("a"));
    tellWarnings(irContentKey(docOf("a")), [broken("said by the save")]);
    checkWorkflow.mockRejectedValueOnce(new Error("no connection"));
    await wait(PAUSE_MS);
    expect(shown()).toEqual(["said by the save"]);
  });

  it("asks 60 times a minute at most, however the person types", async () => {
    const { rerender } = open(docOf(""));
    for (let at = 0; at < 60_000; at += PAUSE_MS) {
      await wait(PAUSE_MS);
      rerender({ ir: docOf(String(at)), workflowId: "wf-1" });
    }
    expect(checkWorkflow.mock.calls.length).toBeLessThanOrEqual(60);
  });

  it("forgets it all when the editor is left, and takes no answer after that", async () => {
    const { unmount } = open(docOf("a"));
    await wait(PAUSE_MS);
    expect(shownAtSteps(docOf("a"))).toBe(true);
    let late!: (answer: { warnings: api.SaveWarning[] }) => void;
    checkWorkflow.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    act(() => void window.dispatchEvent(new Event("focus")));
    await wait(PAUSE_MS);
    unmount();
    late({ warnings: [broken("too late")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(useStepWarnings.getState()).toEqual(NO_WARNINGS);
  });
});

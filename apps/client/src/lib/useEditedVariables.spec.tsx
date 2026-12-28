import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Variable } from "@/api/variables";
import { useEditedVariables } from "@/lib/useEditedVariables";
import { useStepVariables } from "@/store/useStepVariables";

vi.mock("@/api/variables", () => ({ listVariables: vi.fn() }));
const { listVariables } = await import("@/api/variables");

const channel: Variable = { name: "channel", type: "text", default_value: "#test", values: {} };
const held = () => useStepVariables.getState().variables;
const comeBack = () => act(() => void window.dispatchEvent(new Event("focus")));

beforeEach(() => {
  useStepVariables.setState({ variables: null });
  vi.mocked(listVariables).mockReset().mockResolvedValue([channel]);
});

describe("the variables of the workflow in the editor", () => {
  it("are those of its own workspace, whichever is open", async () => {
    renderHook(() => useEditedVariables("org_2"));
    await waitFor(() => expect(held()).toEqual([channel]));
    expect(listVariables).toHaveBeenCalledWith("org_2");
  });

  it("are the open workspace's for a workflow that has none yet", async () => {
    renderHook(() => useEditedVariables(undefined));
    await waitFor(() => expect(held()).toEqual([channel]));
    expect(listVariables).toHaveBeenCalledWith(undefined);
  });

  it("aren't asked for while nobody knows the workspace", async () => {
    renderHook(() => useEditedVariables(null));
    await comeBack();
    expect(listVariables).not.toHaveBeenCalled();
    expect(held()).toBeNull();
  });

  it("are read again on coming back to the tab, and a question that fails keeps what was known", async () => {
    renderHook(() => useEditedVariables("org_1"));
    await waitFor(() => expect(held()).toEqual([channel]));
    vi.mocked(listVariables).mockResolvedValueOnce([]);
    await comeBack();
    await waitFor(() => expect(held()).toEqual([]));
    vi.mocked(listVariables).mockRejectedValueOnce(new Error("offline"));
    await comeBack();
    expect(held()).toEqual([]);
  });

  it("are forgotten with the workflow, and an answer that comes later isn't taken for another's", async () => {
    const known = renderHook(() => useEditedVariables("org_1"));
    await waitFor(() => expect(held()).toEqual([channel]));
    known.unmount();
    expect(held()).toBeNull();

    let answer = (_: Variable[]) => {};
    vi.mocked(listVariables).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { unmount } = renderHook(() => useEditedVariables("org_1"));
    unmount();
    await act(async () => answer([channel]));
    expect(held()).toBeNull();
  });
});

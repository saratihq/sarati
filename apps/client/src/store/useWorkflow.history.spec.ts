import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  patchWorkflowLayout: vi.fn(),
}));

const DOC = {
  nodes: [
    { id: "fetch", name: "Fetch", position: { x: 0, y: 0 } },
    { id: "clean", name: "Clean", position: { x: 300, y: 0 } },
  ],
  edges: [],
};

const store = () => useWorkflow.getState();
const steps = () => (store().workflowJson as typeof DOC).nodes.map((n) => `${n.name} ${n.position.x},${n.position.y}`);
const move = (id: string, x: number, y: number) => store().updateNodePositions({ [id]: { x, y } });
const rename = (id: string, name: string) => store().updateIrNode(id, { name });
const settle = () => vi.advanceTimersByTime(1000);
const lastPlacesKept = () => vi.mocked(api.patchWorkflowLayout).mock.lastCall?.[2];

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(api.patchWorkflowLayout).mockResolvedValue({ updated: 1 });
  store().reset();
  useWorkflow.setState({
    workflowId: "wf-1",
    editorMode: "deployed",
    editBranch: "lane",
    editFromVersion: null,
    workflowJson: DOC,
    workflowIr: DOC,
    lastGeneratedJson: DOC,
  });
  settle();
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
});

describe("undo and redo", () => {
  it("take back a move and nothing else, then the edit before it, and do both again", () => {
    rename("fetch", "Get");
    settle();
    move("clean", 320, 90);
    settle();

    store().undo();
    expect(steps()).toEqual(["Get 0,0", "Clean 300,0"]);
    expect(store().workflowIr).toEqual(store().workflowJson);
    store().undo();
    expect(steps()).toEqual(["Fetch 0,0", "Clean 300,0"]);
    expect(store().history.past).toEqual([]);

    store().redo();
    store().redo();
    expect(steps()).toEqual(["Get 0,0", "Clean 320,90"]);
    expect(store().history.future).toEqual([]);
  });

  it("take steps that were moved together back together", () => {
    store().updateNodePositions({ fetch: { x: 10, y: 50 }, clean: { x: 310, y: 50 } });
    settle();
    store().undo();
    expect(steps()).toEqual(["Fetch 0,0", "Clean 300,0"]);
    expect(store().history.past).toEqual([]);
  });

  it("take a step walked along with the arrow keys back in one", () => {
    for (const x of [10, 20, 30]) move("fetch", x, 0);
    settle();
    store().undo();
    expect(steps()).toEqual(["Fetch 0,0", "Clean 300,0"]);
  });

  it.each([
    ["an edit right after a move", () => (move("clean", 320, 90), store().deleteWorkflowNode("clean")), ["Fetch 0,0", "Clean 320,90"]],
    ["a move right after an edit", () => (rename("clean", "Tidy"), move("clean", 320, 90)), ["Fetch 0,0", "Tidy 300,0"]],
  ])("keep %s apart, however fast it came", (_, both, between) => {
    both();
    store().undo();
    expect(steps()).toEqual(between);
    store().undo();
    expect(steps()).toEqual(["Fetch 0,0", "Clean 300,0"]);
  });

  it("keep the place it goes back to, so it is there after a reload", () => {
    move("clean", 320, 90);
    settle();
    store().undo();
    settle();
    expect(lastPlacesKept()).toEqual({ clean: { x: 300, y: 0 } });
    store().redo();
    settle();
    expect(lastPlacesKept()).toEqual({ clean: { x: 320, y: 90 } });
  });

  it("send no place for an edit, or from an older version", () => {
    rename("clean", "Tidy");
    settle();
    store().undo();
    useWorkflow.setState({ editFromVersion: 1 });
    move("clean", 320, 90);
    settle();
    store().undo();
    settle();
    expect(steps()).toEqual(["Fetch 0,0", "Clean 300,0"]);
    expect(api.patchWorkflowLayout).not.toHaveBeenCalled();
  });

  it("leave nothing to save after a move, or after taking it back", () => {
    move("clean", 320, 90);
    expect(store().dirty).toBe(false);
    store().undo();
    expect(store().dirty).toBe(false);
  });

  it("offer nothing to do again once something new was done", () => {
    rename("fetch", "Get");
    settle();
    store().undo();
    move("clean", 320, 90);
    settle();
    expect(store().history).toMatchObject({ past: [{}], future: [] });
  });

  it("have nothing to do for a step put down where it was", () => {
    move("clean", 300, 0);
    settle();
    expect(store().history).toEqual({ past: [], future: [] });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  patchWorkflowLayout: vi.fn(),
}));

const patchLayout = vi.mocked(api.patchWorkflowLayout);

const DOC = {
  nodes: [
    { id: "fetch", position: { x: 0, y: 0 } },
    { id: "clean", position: { x: 300, y: 0 } },
    // A step may be named after something every object already has.
    { id: "constructor", position: { x: 600, y: 0 } },
  ],
  edges: [],
};

const placed = () =>
  (useWorkflow.getState().workflowJson as typeof DOC).nodes.map((n) => [n.id, n.position.x, n.position.y]);

beforeEach(() => {
  vi.useFakeTimers();
  patchLayout.mockResolvedValue({ updated: 2 });
  useWorkflow.getState().reset();
  useWorkflow.setState({
    workflowId: "wf-1",
    editorMode: "deployed",
    editBranch: "lane",
    editFromVersion: null,
    workflowJson: DOC,
    workflowIr: DOC,
    lastGeneratedJson: DOC,
  });
  vi.runAllTimers();
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
});

describe("moving steps on a saved workflow", () => {
  it("stores every step a drag moved in one layout save, and leaves the others where they were", () => {
    useWorkflow.getState().updateNodePositions({ fetch: { x: 40, y: 80 }, clean: { x: 340, y: 80 } });
    vi.runAllTimers();

    expect(placed()).toEqual([["fetch", 40, 80], ["clean", 340, 80], ["constructor", 600, 0]]);
    expect(useWorkflow.getState().workflowIr).toEqual(useWorkflow.getState().workflowJson);
    expect(patchLayout.mock.calls).toEqual([["wf-1", "lane", { fetch: { x: 40, y: 80 }, clean: { x: 340, y: 80 } }]]);
  });

  it("stores a run of key presses once, where the steps ended up", () => {
    for (const x of [5, 10, 15]) {
      useWorkflow.getState().updateNodePositions({ fetch: { x, y: 0 }, clean: { x: 300 + x, y: 0 } });
      vi.advanceTimersByTime(200);
    }
    vi.runAllTimers();

    expect(patchLayout.mock.calls).toEqual([["wf-1", "lane", { fetch: { x: 15, y: 0 }, clean: { x: 315, y: 0 } }]]);
  });

  it("is no edit: nothing to save, nothing to undo", () => {
    useWorkflow.getState().updateNodePositions({ fetch: { x: 40, y: 80 }, clean: { x: 340, y: 80 } });
    vi.runAllTimers();

    expect(useWorkflow.getState().dirty).toBe(false);
    expect(useWorkflow.getState().history.past).toEqual([]);
  });
});

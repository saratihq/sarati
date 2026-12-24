import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  patchWorkflowLayout: vi.fn(),
  commitVersion: vi.fn(),
  rollbackVersion: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const patchLayout = vi.mocked(api.patchWorkflowLayout);
const commitVersion = vi.mocked(api.commitVersion);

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

  it("is no edit: nothing to save, and one step to undo", () => {
    useWorkflow.getState().updateNodePositions({ fetch: { x: 40, y: 80 }, clean: { x: 340, y: 80 } });
    vi.runAllTimers();

    expect(useWorkflow.getState().dirty).toBe(false);
    expect(useWorkflow.getState().history.past).toHaveLength(1);
  });
});

describe("moving steps around a save", () => {
  const move = (x: number) => useWorkflow.getState().updateNodePositions({ fetch: { x, y: 80 } });
  const rename = (name: string) => useWorkflow.getState().updateIrNode("clean", { name });
  /** A save the service has not answered yet; `answer` stores the document it was sent, or finds `head` already says the same. */
  const heldSave = () => {
    let answer = (_head?: typeof DOC): void => undefined;
    commitVersion.mockImplementationOnce((_id, sent) => new Promise((resolve) => {
      answer = (head) => resolve({ id: "v-2", version_number: 2, no_changes: Boolean(head), workflow_json: structuredClone(head ?? sent.workflow_json!) });
    }));
    const saved = useWorkflow.getState().saveDeployedEdits();
    return { saved, answer: (head?: typeof DOC) => answer(head) };
  };

  it("stores a move made while the save ran on the version it made, which was sent without it", async () => {
    rename("Clean orders");
    const { saved, answer } = heldSave();
    move(40);
    // The version being replaced takes the move, and the new one does not have it.
    vi.advanceTimersByTime(1000);
    patchLayout.mockClear();
    answer();
    await saved;
    vi.runAllTimers();

    expect(patchLayout.mock.calls).toEqual([["wf-1", "lane", { fetch: { x: 40, y: 80 } }]]);
    expect(useWorkflow.getState().dirty).toBe(false);
  });

  it("asks for nothing more when no step moved meanwhile", async () => {
    move(40);
    vi.runAllTimers();
    patchLayout.mockClear();
    rename("Clean orders");
    const { saved, answer } = heldSave();
    answer();
    await saved;
    vi.runAllTimers();

    expect(patchLayout).not.toHaveBeenCalled();
  });

  describe("from an older version", () => {
    beforeEach(() => useWorkflow.setState({ editFromVersion: 1 }));

    it("stores no move before the save, and every one after it", async () => {
      move(20);
      vi.runAllTimers();
      expect(patchLayout).not.toHaveBeenCalled();

      rename("Clean orders");
      const { saved, answer } = heldSave();
      move(40);
      answer();
      await saved;
      vi.runAllTimers();
      expect(patchLayout.mock.calls).toEqual([["wf-1", "lane", { fetch: { x: 40, y: 80 } }]]);

      move(60);
      vi.runAllTimers();
      expect(patchLayout).toHaveBeenLastCalledWith("wf-1", "lane", { fetch: { x: 60, y: 80 } });
    });

    it("keeps the steps moved before it was saved as it is, though it comes back with its own places", async () => {
      vi.mocked(api.rollbackVersion).mockResolvedValue({ id: "v3", version_number: 3, workflow_json: DOC });
      move(40);
      await useWorkflow.getState().saveDeployedEdits();
      vi.runAllTimers();

      expect(api.rollbackVersion).toHaveBeenCalledTimes(1);
      expect(patchLayout.mock.calls).toEqual([["wf-1", "lane", { fetch: { x: 40, y: 80 } }]]);
    });

    it("says it continued from that version on the save that did, and not on the next", async () => {
      for (const name of ["Clean orders", "Clean all orders"]) {
        rename(name);
        const { saved, answer } = heldSave();
        answer();
        await saved;
      }

      expect(commitVersion.mock.calls.map(([, sent]) => sent.commit_message)).toEqual(["Continued from v1", undefined]);
    });

    it("keeps the places on screen when the newest version already says the same", async () => {
      move(20);
      rename("Clean orders");
      const { saved, answer } = heldSave();
      answer({ ...DOC, nodes: DOC.nodes.map((n) => (n.id === "clean" ? { ...n, name: "Clean orders" } : n)) });
      expect((await saved).kind).toBe("unchanged");
      vi.runAllTimers();

      expect(patchLayout.mock.calls).toEqual([["wf-1", "lane", { fetch: { x: 20, y: 80 } }]]);
    });

    it("is still that version when the save fails", async () => {
      rename("Clean orders");
      commitVersion.mockRejectedValueOnce(new api.ApiError("Internal server error", 500));
      await useWorkflow.getState().saveDeployedEdits();
      move(40);
      vi.runAllTimers();

      expect(patchLayout).not.toHaveBeenCalled();
    });
  });
});

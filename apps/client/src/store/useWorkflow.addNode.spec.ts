import { beforeEach, describe, expect, it } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import { useWorkflow } from "@/store/useWorkflow";

const codeEntry: NodeTypeEntry = {
  name: "Code",
  type: "orchestr:code",
  category: "control",
  description: "Run a snippet",
  auth: "none",
  parameters: {
    language: { type: "string", required: false, default: "js", options: [{ label: "JavaScript", value: "js" }] },
    code: { type: "string", required: true },
  },
};

beforeEach(() => {
  const doc = { nodes: [], edges: [] };
  useWorkflow.setState({ workflowJson: doc, workflowIr: doc, lastGeneratedJson: doc });
});

describe("adding a Code step from the catalog", () => {
  it("writes no language, so it runs in the one the service names its default", () => {
    useWorkflow.getState().addIrNodeFromCatalog(codeEntry);

    const [node] = (useWorkflow.getState().workflowJson as { nodes: Array<{ parameters: Record<string, unknown> }> }).nodes;
    expect(node?.parameters).toEqual({ code: "// steps holds what earlier steps gave, trigger what started the run\nreturn steps;" });
  });
});

describe("the id of a step added from the catalog", () => {
  const ids = () => (useWorkflow.getState().workflowJson as { nodes: Array<{ id: string }> }).nodes.map((n) => n.id);
  const add = (name: string, type = "http.send_request") => useWorkflow.getState().addIrNodeFromCatalog({ ...codeEntry, name, type });

  it("comes from its name, and is never one a run fills in itself", () => {
    for (const name of ["Send it", "Send it", "Trigger", "Item"]) add(name);
    add("Loop", "orchestr:loop");
    expect(ids()).toEqual(["send_it", "send_it_2", "trigger_2", "item_2", "loop"]);
  });
});

describe("the name of a step the editor makes", () => {
  const steps = (mirror: "workflowJson" | "workflowIr") => (useWorkflow.getState()[mirror] as { nodes: Array<{ id: string; name: string }> }).nodes;

  it("stays within what a save takes, from the catalog and pasted, and leaves the step that was copied alone", () => {
    const long = "Send it ".repeat(40);
    useWorkflow.getState().addIrNodeFromCatalog({ ...codeEntry, name: long, type: "http.send_request" });
    expect(steps("workflowJson").map(({ name }) => name)).toEqual([long.slice(0, 200)]);

    const stored = { nodes: [{ id: "old", name: long, node_type: "http.send_request", parameters: {} }], edges: [] };
    useWorkflow.setState({ workflowJson: stored, workflowIr: stored });
    useWorkflow.getState().pasteNodes(stored.nodes, []);
    for (const mirror of ["workflowJson", "workflowIr"] as const) {
      expect(steps(mirror).map(({ name }) => name)).toEqual([long, long.slice(0, 200)]);
    }
  });

  it("is kept as it is in a paste, a missing one too", () => {
    const nodes = [{ id: "a", name: "Send mail", node_type: "http.send_request" }, { id: "b", node_type: "http.send_request" }];
    useWorkflow.getState().pasteNodes(nodes, []);
    expect(steps("workflowJson").map((step) => ["name" in step, step.name])).toEqual([[true, "Send mail"], [false, undefined]]);
  });
});

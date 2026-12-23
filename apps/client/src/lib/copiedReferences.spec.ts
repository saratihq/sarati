import { beforeEach, describe, expect, it, vi } from "vitest";
import { getIrEdges, getIrNodes, type IrNode } from "@/lib/irGraph";
import { toast } from "@/lib/toast";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const step = (id: string, parameters: Record<string, unknown> = {}, node_type = "http.send_request", name = id): IrNode => ({
  id, name, node_type, parameters, position: { x: 0, y: 0 }, metadata: {},
});
const wire = (source_node_id: string, target_node_id: string, port_type = "main") => ({
  id: `e-${source_node_id}-${target_node_id}`, source_node_id, target_node_id, source_port: 0, target_port: 0, port_type,
});
const open = (nodes: IrNode[], edges = [] as ReturnType<typeof wire>[]) => {
  const doc = { version: "1", name: "Copies", nodes, edges };
  useWorkflow.setState({ workflowJson: doc, workflowIr: structuredClone(doc) });
};
const paste = (nodes: IrNode[], edges = [] as ReturnType<typeof wire>[]) => useWorkflow.getState().pasteNodes(nodes, edges);
const held = (id: string) => getIrNodes(useWorkflow.getState().workflowJson!).find((n) => n.id === id)!.parameters;
const code = (text: string) => step("b", { code: text }, "orchestr:code");

beforeEach(() => {
  vi.clearAllMocks();
  useWorkflow.getState().reset();
});

describe("a step copied together with the step it reads", () => {
  it.each([
    ["the whole field", "{{a.text}}", "{{a_2.text}}"],
    ["the step's whole output", "{{a}}", "{{a_2}}"],
    ["a text around it, and spaces inside it", "Hi {{ a.text }}, {{a .list.0}}", "Hi {{ a_2.text }}, {{a_2 .list.0}}"],
    ["an object and a list", { to: ["{{a.to}}", 5, null], n: { deep: "{{a.n}}" } }, { to: ["{{a_2.to}}", 5, null], n: { deep: "{{a_2.n}}" } }],
    ["a step that wasn't copied", "{{c.a}} {{ab.a}} {{A.a}}", "{{c.a}} {{ab.a}} {{A.a}}"],
    ["the trigger, the account and a variable", "{{trigger.a}} {{$account.email}} {{$a.b}}", "{{trigger.a}} {{$account.email}} {{$a.b}}"],
    ["text that is no reference", "a.text {a.text} {{a.text} a", "a.text {a.text} {{a.text} a"],
  ])("reads the copy: %s", (_, field, copied) => {
    const nodes = [step("a"), step("b", { field }), step("c"), step("trigger", {}, "orchestr:trigger")];
    open(nodes);
    paste([nodes[0]!, nodes[1]!, nodes[3]!]);
    expect(held("b_2")).toEqual({ field: copied });
    expect(held("b")).toEqual({ field });
    expect(getIrNodes(useWorkflow.getState().workflowIr!).find((n) => n.id === "b_2")!.parameters).toEqual({ field: copied });
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("reads the original when only it was copied", () => {
    open([step("a"), step("b", { field: "{{a.text}}" })]);
    paste([step("b", { field: "{{a.text}}" })]);
    expect(held("b_2")).toEqual({ field: "{{a.text}}" });
  });

  it("reads the copy made by the same paste, however often it is pasted", () => {
    const nodes = [step("a"), step("b", { field: "{{a.text}}" })];
    open(nodes);
    paste(nodes);
    paste(nodes);
    expect([held("b_2"), held("b_3")]).toEqual([{ field: "{{a_2.text}}" }, { field: "{{a_3.text}}" }]);
  });

  it("does so in another workflow too, where a copy takes its id from its name and may take another's", () => {
    open([step("fetch_rows")]);
    const copied = [step("a", {}, "http.send_request", "B"), step("b", { field: "{{a.x}} {{b.y}}" }, "http.send_request", "A")];
    expect(paste(copied)).toEqual(["b", "a"]);
    expect(held("a")).toEqual({ field: "{{b.x}} {{a.y}}" });
  });

  it("does so for an AI step's tools", () => {
    const nodes = [step("a"), step("ai", { prompt: "{{a.text}}" }, "orchestr:agent"), step("tool", { url: "{{a.url}}" })];
    const edges = [wire("a", "ai"), wire("ai", "tool", "tool")];
    open(nodes, edges);
    paste(nodes, edges);
    expect([held("ai_2"), held("tool_2")]).toEqual([{ prompt: "{{a_2.text}}" }, { url: "{{a_2.url}}" }]);
    expect(getIrEdges(useWorkflow.getState().workflowJson!).filter((e) => e.port_type === "tool").map((e) => e.target_node_id)).toEqual(["tool", "tool_2"]);
  });

  it.each([
    [undefined, "{{item.id}} {{itemIndex}} {{loopRound}} {{loopPrev.a}}"],
    ["row", "{{row.id}} {{rowIndex}}"],
  ])("leaves a loop's own words, even where a copied step has such a name (%s)", (item_var, field) => {
    const nodes = [step("each", { item_var }, "orchestr:loop"), step("item"), step("row"), step("rowIndex"), step("b", { field, all: "{{each}}" })];
    open(nodes);
    paste(item_var ? nodes : nodes.slice(1));
    expect(held("b_2")).toEqual({ field, all: item_var ? "{{each_2}}" : "{{each}}" });
  });
});

describe("wires copied together with their steps", () => {
  it("get the ids they would have if they were drawn, so no two between the same steps share one", () => {
    const lanes = [["main", 0], ["main", 1], ["error", 0], ["tool", 0]] as const;
    open([step("a"), step("b")]);
    for (const [lane, port] of lanes) useWorkflow.getState().addWorkflowConnection("a", "b", port, lane);
    const { nodes, edges } = useWorkflow.getState().workflowJson as { nodes: IrNode[]; edges: ReturnType<typeof wire>[] };
    paste(nodes, edges);
    const ids = getIrEdges(useWorkflow.getState().workflowJson!).map((e) => e.id);
    expect(ids.slice(4)).toEqual(["e-a_2-b_2", "e-a_2-p1-b_2", "e-a_2-err-b_2", "e-a_2-tool-b_2"]);
    for (const [lane, port] of lanes) useWorkflow.getState().addWorkflowConnection("a_2", "b_2", port, lane);
    expect(getIrEdges(useWorkflow.getState().workflowJson!).map((e) => e.id)).toEqual(ids);
    expect(new Set(ids).size).toBe(8);
  });
});

describe("a Code step copied together with the step it reads", () => {
  it.each([
    ["return steps.a.text + steps.c.a;", "return steps.a_2.text + steps.c.a;"],
    ["return steps?.a?.text;", "return steps?.a_2?.text;"],
    [`return [steps["a"], steps[ 'a' ].b, steps?.["a"]];`, `return [steps["a_2"], steps[ 'a_2' ].b, steps?.["a_2"]];`],
    ["return { ...steps.a, t: trigger.a };", "return { ...steps.a_2, t: trigger.a };"],
    ['return "{{a.text}}";', 'return "{{a.text}}";'],
  ])("reads the copy in: %s", (written, copied) => {
    open([step("a"), code(written), step("c")]);
    paste([step("a"), code(written)]);
    expect(held("b_2")).toEqual({ code: copied });
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("leaves what only looks like it", () => {
    const written = "return run.steps.a + mysteps.a + $steps.a + steps.ab + steps.b2;";
    open([step("a"), code(written)]);
    paste([step("a"), code(written)]);
    expect(held("b_2")).toEqual({ code: written });
  });

  it("leaves a loop's own words", () => {
    const nodes = [step("each", {}, "orchestr:loop"), step("item"), code("return steps.item.id;")];
    open(nodes);
    paste(nodes);
    expect(held("b_2")).toEqual({ code: "return steps.item.id;" });
  });

  it("stays valid code where the copy's id starts with a digit", () => {
    open([]);
    paste([step("a", {}, "http.send_request", "2nd try"), code("return steps.a.x + steps?.a.y;")]);
    expect(held("b")).toEqual({ code: 'return steps["2nd_try"].x + steps?.["2nd_try"].y;' });
  });

  it.each(["const { a } = steps; return a;", 'const id = "a"; return steps[id];', "const s = steps; return s.a;"])(
    "says so where the code names it another way: %s",
    (written) => {
      open([step("a"), code(written)]);
      paste([step("a"), code(written)]);
      expect(held("b_2")).toEqual({ code: written });
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith('Check the code of the pasted "b"', expect.stringContaining("not the copy"));
    },
  );
});

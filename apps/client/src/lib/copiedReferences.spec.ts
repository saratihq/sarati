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

  it.each([
    ["behind every ??", '{{a.to ?? d.to ?? "none"}}', '{{a_2.to ?? d_2.to ?? "none"}}'],
    ["but not in a fixed text, nor a step left behind", '{{ c.to ?? a.to ?? "d.to ?? a" }}', '{{ c.to ?? a_2.to ?? "d.to ?? a" }}'],
    ["where the ?? can't be read", "{{a.to ?? d.to + 1}}", "{{a_2.to ?? d_2.to + 1}}"],
  ])("reads the copies %s", (_, field, copied) => {
    const nodes = [step("a"), step("d"), step("b", { field }), step("c")];
    open(nodes);
    paste(nodes.slice(0, 3));
    expect(held("b_2")).toEqual({ field: copied });
  });

  it.each([
    ["with its loop", ["each", "a", "b"], "{{each_2.0.a_2.x ?? loopPrev.a_2.x}}"],
    ["without it, whose rounds hold the original", ["a", "b"], "{{each.0.a.x ?? loopPrev.a_2.x}}"],
  ])("reads the copy of a step in a loop's rounds, copied %s", (_, along, copied) => {
    const nodes = [step("each", {}, "orchestr:loop"), step("a"), step("b", { field: "{{each.0.a.x ?? loopPrev.a.x}}" })];
    open(nodes);
    paste(nodes.filter(({ id }) => along.includes(id)));
    expect(held("b_2")).toEqual({ field: copied });
  });

  it("reads it in the rounds of a loop that keeps its id in another workflow", () => {
    open([step("a")]);
    paste([step("each", {}, "orchestr:loop"), step("a"), step("b", { field: "{{each.0.a.x}}" })]);
    expect(held("b")).toEqual({ field: "{{each.0.a_2.x}}" });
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

describe("a copy's id is never a name that means something else", () => {
  const named = (id: string, name: string, parameters = {}, type?: string) => step(id, parameters, type, name);
  const start = step("start", {}, "orchestr:trigger");

  it("not the trigger's", () => {
    open([start]);
    expect(paste([named("begin", "Trigger"), step("b", { field: "{{begin.x}} {{trigger.x}}" })])).toEqual(["trigger_2", "b"]);
    expect(held("b")).toEqual({ field: "{{trigger_2.x}} {{trigger.x}}" });
  });

  it.each([
    ["a loop on the canvas", [step("each", {}, "orchestr:loop")], [], "Item", "item_2"],
    ["the word a loop on the canvas is given", [step("each", { item_var: "row" }, "orchestr:loop")], [], "Row", "row_2"],
    ["a loop pasted with it", [], [named("each", "Each", { item_var: "row" }, "orchestr:loop")], "Row", "row_2"],
    ["a loop added later", [], [], "Item", "item_2"],
    ["no loop here", [], [], "Row", "row"],
  ])("not a loop's own: %s", (_, canvas, along, name, id) => {
    open(canvas);
    paste([...along, named("a", name), step("b", { field: "{{a.x}}" })]);
    expect(held("b")).toEqual({ field: `{{${id}.x}}` });
  });

  it.each([
    ["a field", step("b", { list: [{ field: "{{fetch.x}} {{ fetch_2.x }}" }] }), { list: [{ field: "{{fetch.x}} {{ fetch_3.x }}" }] }],
    ["a field, behind a ??", step("b", { field: "{{gone.x ?? fetch.x ?? fetch_2.x}}" }), { field: "{{gone.x ?? fetch.x ?? fetch_3.x}}" }],
    ["code", code("return [steps.fetch.x, steps['fetch_2'].x];"), { code: "return [steps.fetch.x, steps['fetch_3'].x];" }],
    ["code that names it another way", code("const { fetch } = steps; return [fetch.x, steps.fetch_2.x];"), { code: "const { fetch } = steps; return [fetch.x, steps.fetch_3.x];" }],
  ])("nor that of a step left behind, which the pasted ones read in %s", (_, reader, copied) => {
    open([start, step("fetch_2")]);
    expect(paste([named("fetch_2", "Fetch"), reader])).toEqual(["fetch_3", "b"]);
    expect(held("b")).toEqual(copied);
  });

  it("but keeps the plain one where the step it named came along, or where nothing reads it", () => {
    open([]);
    expect(paste([named("fetch", "Fetch"), named("fetch_2", "Fetch"), step("b", { field: "{{fetch.x}} {{fetch_2.x}}" })])).toEqual(["fetch", "fetch_2", "b"]);
    open([]);
    expect(paste([named("fetch_2", "Fetch"), code("return fetch;")])).toEqual(["fetch", "b"]);
  });
});

describe("a copied step whose own id is a name the run fills in", () => {
  const reader = step("b", { field: "{{item.id}} {{trigger.x}}" });

  it.each([
    ["a field", reader],
    ["code", code("return steps.item.id;")],
  ])("is named, as its reader's %s may still mean the original", (_, b) => {
    open([step("each", {}, "orchestr:loop"), step("item"), b]);
    paste([step("item"), b, step("c", { field: "{{b.x}}" })]);
    expect(held("b_2")).toEqual(b.parameters);
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('Check "item" in the pasted "b"', expect.stringContaining("A loop or the trigger uses that name too"));
  });

  it.each([
    ["the trigger step itself", step("trigger", {}, "orchestr:trigger"), code("// steps holds earlier outputs, trigger the firing event\nreturn steps;")],
    ["an app's trigger", { ...step("trigger", {}, "gmail.new_email"), metadata: { trigger: true } }, reader],
    ["a step nothing reads", step("item"), step("b", { field: "{{trigger.x}}" })],
  ])("but not %s", (_, a, b) => {
    open([step("each", {}, "orchestr:loop"), a, b]);
    paste([a, b]);
    expect(toast.warning).not.toHaveBeenCalled();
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

  it("says nothing where the copy has the id its code names", () => {
    open([]);
    expect(paste([step("a"), code("const { a } = steps; return a;")])).toEqual(["a", "b"]);
    expect(toast.warning).not.toHaveBeenCalled();
  });
});

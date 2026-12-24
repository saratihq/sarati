import { describe, expect, it } from "vitest";
import type { IrNode } from "@/lib/irGraph";
import { canTestAlone, dataForTest, whereToGet } from "@/lib/testData";

const step = (id: string, parameters: Record<string, unknown> = {}, node_type = "slack.send_channel_message", name = id): IrNode => ({
  id,
  name,
  node_type,
  parameters,
});
const code = (id: string, text: string) => step(id, { code: text }, "orchestr:code");
const start = (node_type = "orchestr:webhook") => step("start", {}, node_type, "Start");
/** The steps one after another, in the document in the order `order` gives. */
const chain = (nodes: IrNode[], order = nodes) => ({
  nodes: order,
  edges: nodes.slice(1).map((node, i) => ({ id: `e${i}`, source_node_id: nodes[i]!.id, source_port: 0, target_node_id: node.id, target_port: 0 })),
});

describe("what a test takes along", () => {
  const data = (tested: IrNode, samples: Record<string, unknown>, doc = chain([start(), step("fetch"), step("late"), tested])) =>
    dataForTest(doc, [tested], samples);

  it("is the last output of each step it reads, and an empty one, named, for each that has none", () => {
    const reads = step("send", { text: "{{fetch.a}} {{ trigger.b }}", more: { deep: ["{{late.c}}"] } });
    expect(data(reads, { fetch: { a: 1 }, other: 2 })).toEqual({
      scope: { fetch: { a: 1 }, trigger: {}, late: {} },
      missing: ["trigger", "late"],
    });
  });

  it.each([
    ["asks for both where neither is known", {}, { fetch: {}, late: {} }, ["fetch", "late"]],
    ["sends the second, and asks for the first", { late: { to: "b" } }, { fetch: {}, late: { to: "b" } }, ["fetch"]],
    ["asks for the second where the first gave nothing", { fetch: { to: null } }, { fetch: { to: null }, late: {} }, ["late"]],
    ["needs no second where the first gave a value", { fetch: { to: "a" } }, { fetch: { to: "a" } }, []],
  ])("goes by what a ?? reads: %s", (_, samples, scope, missing) => {
    expect(data(step("send", { to: '{{fetch.to ?? late.to ?? "none"}}' }), samples)).toEqual({ scope, missing });
  });

  it("takes an output that is empty or null as one", () => {
    const reads = step("send", { text: "{{fetch.a}} {{late.b}}" });
    expect(data(reads, { fetch: null, late: undefined })).toEqual({ scope: { fetch: null, late: undefined }, missing: [] });
  });

  it("leaves out the step's own output and what isn't a step", () => {
    expect(data(step("send", { text: "{{send.a}} {{$account.email}} {{ }}" }), { send: 1 })).toEqual({ scope: {}, missing: [] });
  });

  it("isn't fooled by a name every object has", () => {
    expect(data(step("send", { text: "{{constructor.name}}" }), {}).missing).toEqual(["constructor"]);
  });

  it.each([
    ["steps.fetch.total", ["fetch"]],
    ["steps?.fetch", ["fetch"]],
    ['steps["fetch"].total', ["fetch"]],
    ["trigger.email", ["trigger"]],
    ['trigger["email"]', ["trigger"]],
    ["trigger?.email", ["trigger"]],
    ["steps.hasOwnProperty('fetch')", []],
    ["// the trigger, then more\nreturn 1", []],
    ["order.trigger.email", []],
    ['"{{fetch.total}}"', []],
  ])("reads what code reads: %s", (text, missing) => {
    expect(data(code("sum", `return ${text};`), {}).missing).toEqual(missing);
  });

  it("gives code what it reads", () => {
    expect(data(code("sum", "return steps.fetch.total;"), { fetch: { total: 5 }, late: 1, trigger: 2 }).scope).toEqual({ fetch: { total: 5 }, trigger: 2 });
  });

  it("gives code that goes through the steps another way all there is before it, and nothing from after it", () => {
    const sum = code("sum", "return Object.keys(steps);");
    const doc = chain([start(), step("fetch"), step("late"), sum, step("after")]);
    expect(data(sum, { fetch: 1, after: 3, trigger: 4 }, doc)).toEqual({ scope: { fetch: 1, trigger: 4 }, missing: [] });
  });

  it("asks for nothing an agent's instructions name, since a run sends them as they are written", () => {
    for (const system_prompt of ["Sign off as {{first_name}}.", "Answer from {{fetch.rows}}."]) {
      expect(data(step("agent", { system_prompt, input: "Hi" }, "orchestr:agent"), {})).toEqual({ scope: {}, missing: [] });
      expect(data(step("agent", { system_prompt, input: "{{late.a}}" }, "orchestr:agent"), {}).missing).toEqual(["late"]);
    }
    expect(data(step("ask", { system_prompt: "Answer from {{fetch.rows}}." }), {}).missing).toEqual(["fetch"]);
  });

  it("counts an agent's tools, and gives the agent the trigger's data without asking for it", () => {
    const agent = step("agent", { input: "{{fetch.a}}" }, "orchestr:agent");
    const doc = chain([start(), step("fetch"), agent]);
    const tools = [agent, step("lookup", { id: "{{late.id}}" })];
    expect(dataForTest(doc, tools, { trigger: 1 })).toEqual({ scope: { fetch: {}, late: {}, trigger: 1 }, missing: ["fetch", "late"] });
    expect(dataForTest(doc, tools, {}).missing).toEqual(["fetch", "late"]);
  });
});

describe("where the missing data comes from", () => {
  const ask = (doc: Record<string, unknown>, missing: string[], samples = {}) => {
    const { labels, first } = whereToGet(doc, missing, samples);
    return { labels, first: first?.id };
  };

  it("names the steps in the order they run, and starts with the earliest", () => {
    const nodes = [start(), step("fetch", {}, undefined, "Fetch orders"), step("late", {}, undefined, " "), step("send")];
    const doc = chain(nodes, [...nodes].reverse());
    expect(ask(doc, ["late", "fetch"])).toEqual({ labels: ["Fetch orders", "late"], first: "fetch" });
    expect(ask(doc, ["late", "trigger"])).toEqual({ labels: ["Start", "late"], first: "start" });
  });

  it("passes over a step that has no test of its own", () => {
    const doc = chain([start(), step("each", {}, "orchestr:loop"), step("fetch"), step("send")]);
    expect(ask(doc, ["each", "fetch"])).toEqual({ labels: ["each", "fetch"], first: "fetch" });
    expect(ask(doc, ["each"])).toEqual({ labels: ["each"], first: undefined });
  });

  it("leads nowhere for a loop's item, nor to a step that itself needs one", () => {
    const doc = chain([start(), step("each", { item_var: "row" }, "orchestr:loop"), step("price", { of: "{{row.id}}" }), step("send")]);
    expect(ask(doc, ["row"])).toEqual({ labels: ["{{row}}"], first: undefined });
    expect(ask(doc, ["price"])).toEqual({ labels: ["price"], first: undefined });
  });

  it("leads to a step that needs another one first, which it asks for itself", () => {
    const doc = chain([start(), step("fetch"), step("price", { of: "{{fetch.id}}" }), step("send")]);
    expect(ask(doc, ["price"]).first).toBe("price");
  });

  it("doesn't take the id of the trigger for its data", () => {
    expect(ask(chain([start(), step("send")]), ["start"])).toEqual({ labels: ["{{start}}"], first: undefined });
  });
});

it.each([
  ["slack.send_channel_message", true],
  ["orchestr:code", true],
  ["orchestr:webhook", false],
  ["orchestr:agent", false],
  ["orchestr:call_workflow", false],
  ["orchestr:loop", false],
  ["orchestr:wait_for_duration", false],
  ["orchestr:wait_for_event", false],
])("%s has a test of its own: %s", (node_type, expected) => {
  expect(canTestAlone(step("a", {}, node_type))).toBe(expected);
});

import { describe, expect, it } from "vitest";
import { answeringOf, answerSaidOn, replyStepFor, REPLY_STEP } from "@/lib/answering";
import type { IrDocument, IrNode } from "@/lib/irGraph";

const step = (id: string, node_type = "http.send_request", at: [number, number] = [0, 0]): IrNode => ({
  id,
  name: id.toUpperCase(),
  node_type,
  parameters: {},
  position: { x: at[0], y: at[1] },
});
const chat = step("trigger", "orchestr:chat");
const callable = step("trigger", "orchestr:tool_trigger");
const reply = (id = "reply") => step(id, REPLY_STEP);

/** Wires as `from>to`, `from:port>to`, `from!to` for a failure's and `from*to` for an agent's tool. */
const doc = (nodes: IrNode[], ...wires: string[]): IrDocument => ({
  nodes,
  edges: wires.map((wire) => {
    const [, from, port, kind, to] = /^(\w+)(?::(\d+))?([>!*])(\w+)$/.exec(wire)!;
    return {
      id: wire,
      source_node_id: from,
      source_port: Number(port ?? 0),
      target_node_id: to,
      target_port: 0,
      port_type: { ">": "main", "!": "error", "*": "tool" }[kind!],
    };
  }),
});

const last = (d: IrDocument) => answeringOf(d)?.last.map(({ id }) => id);
const racing = (d: IrDocument) => [...(answeringOf(d)?.racing ?? [])];
const tags = (d: IrDocument) => Object.fromEntries([...answerSaidOn(d)].map(([id, { tag }]) => [id, tag?.text]));

describe("which step answers", () => {
  it("is nobody's question in a workflow nobody waits for", () => {
    const hook = step("trigger", "orchestr:webhook");
    expect(answeringOf(doc([hook, step("a")], "trigger>a"))).toBeNull();
    expect(answerSaidOn(doc([hook, step("a")], "trigger>a")).size).toBe(0);
    expect(answerSaidOn(doc([hook, reply()], "trigger>reply")).get("reply")).toEqual({ subtitle: "Nobody waits for it" });
  });

  it("is the last step while there is no Reply, and the Reply steps alone where there are any", () => {
    const steps = [chat, step("a"), step("b")];
    expect(last(doc(steps, "trigger>a", "a>b"))).toEqual(["b"]);
    const replied = doc([...steps, reply()], "trigger>a", "a>reply", "reply>b");
    expect(answeringOf(replied)).toMatchObject({ asker: "visitor", replies: [{ id: "reply" }], last: [] });
  });

  it("is no step of a loop's rounds, no tool of an agent, and none that returns nothing", () => {
    const loop = step("loop", "orchestr:loop");
    const agent = step("agent", "orchestr:agent");
    expect(last(doc([chat, loop, step("a")], "trigger>loop", "loop:0>a"))).toEqual(["loop"]);
    expect(last(doc([chat, agent, step("tool")], "trigger>agent", "agent*tool"))).toEqual(["agent"]);
    const wait = step("wait", "orchestr:wait_for_duration");
    expect(last(doc([chat, step("a"), wait], "trigger>a", "trigger>wait"))).toEqual(["a"]);
  });
});

describe("two last steps", () => {
  const branch = step("if", "orchestr:if");

  it("race where one run comes to both, and not on the two ways of an If", () => {
    expect(racing(doc([chat, step("a"), step("b")], "trigger>a", "trigger>b"))).toEqual(["a", "b"]);
    expect(racing(doc([chat, branch, step("a"), step("b")], "trigger>if", "if:0>a", "if:1>b"))).toEqual([]);
    expect(racing(doc([chat, branch, step("a"), step("b")], "trigger>if", "if:0>a", "trigger>b"))).toEqual(["a", "b"]);
  });

  it("don't race where the one runs only when the other failed", () => {
    expect(racing(doc([chat, step("a"), step("sorry")], "trigger>a", "a!sorry"))).toEqual([]);
  });

  it("are told apart however many ways join again before them", () => {
    const nodes: IrNode[] = [chat];
    const wires: string[] = [];
    let from = "trigger";
    for (let i = 0; i < 8; i += 1) {
      nodes.push(step(`l${i}`), step(`r${i}`), step(`j${i}`));
      wires.push(`${from}>l${i}`, `${from}>r${i}`, `l${i}>j${i}`, `r${i}>j${i}`);
      from = `j${i}`;
    }
    expect(racing(doc([...nodes, step("a"), step("b")], ...wires, `${from}>a`, `${from}>b`))).toEqual(["a", "b"]);
  });
});

describe("what the cards say", () => {
  it("under the last step: at the end, or only if it ends last", () => {
    expect(tags(doc([chat, step("a")], "trigger>a"))).toEqual({ a: "Answers when the run ends" });
    const both = doc([chat, step("a"), step("b")], "trigger>a", "trigger>b");
    expect(tags(both)).toEqual({ a: "Answers if it ends last", b: "Answers if it ends last" });
    expect(answerSaidOn(both).get("a")?.tag?.warns).toBe(true);
  });

  it("on a Reply step: now, and that the run goes on where it does", () => {
    const subtitle = (d: IrDocument) => answerSaidOn(d).get("reply")?.subtitle;
    expect(subtitle(doc([chat, reply(), step("a")], "trigger>reply", "reply>a"))).toBe("Answers now, the run goes on");
    expect(subtitle(doc([chat, reply()], "trigger>reply"))).toBe("Answers now");
    expect(subtitle(doc([callable, reply()], "trigger>reply"))).toBe("Answers now");
  });

  it("under a Reply step a calling workflow has to wait past: when it gets it", () => {
    const said = answerSaidOn(doc([callable, reply(), step("a")], "trigger>reply", "reply>a"));
    expect([...said]).toEqual([["reply", { tag: expect.objectContaining({ text: "Workflows get it when the run ends" }) }]]);
  });
});

describe("the Reply step the editor adds", () => {
  const added = (d: IrDocument) => {
    const { node, after } = replyStepFor(d);
    return { answer: node.parameters?.answer, after };
  };

  it("answers with what the last step returns, an agent's too, as without a Reply step", () => {
    expect(added(doc([chat, step("a")], "trigger>a"))).toEqual({ answer: "{{a}}", after: [{ id: "a", port: 0 }] });
    const agent = step("ask", "orchestr:agent");
    expect(added(doc([chat, agent], "trigger>ask"))).toEqual({ answer: "{{ask}}", after: [{ id: "ask", port: 0 }] });
  });

  it("follows one of two that race, the agent before others, and both ways of an If", () => {
    const agent = step("ask", "orchestr:agent");
    expect(added(doc([chat, step("log"), agent], "trigger>log", "trigger>ask"))).toEqual({
      answer: "{{ask}}",
      after: [{ id: "ask", port: 0 }],
    });
    const branch = step("if", "orchestr:if");
    expect(added(doc([chat, branch, step("a"), step("b")], "trigger>if", "if:0>a", "if:1>b"))).toEqual({
      answer: "{{a ?? b}}",
      after: [
        { id: "a", port: 0 },
        { id: "b", port: 0 },
      ],
    });
  });

  it("comes after a loop's rounds and leaves the answer to write, which would hold what every step in it returned", () => {
    const loop = step("each", "orchestr:loop");
    expect(added(doc([chat, loop, step("a")], "trigger>each", "each:0>a"))).toEqual({
      answer: "",
      after: [{ id: "each", port: 1 }],
    });
    const ways = doc([chat, step("if", "orchestr:if"), step("b"), loop, step("a")], "trigger>if", "if:0>b", "if:1>each", "each:0>a");
    expect(added(ways).answer).toBe("");
  });

  it("comes right after the trigger where there is no step yet", () => {
    expect(added(doc([chat]))).toEqual({ answer: "", after: [{ id: "trigger", port: 0 }] });
  });

  it("stands to the right of the step it follows, under a free id", () => {
    const d = doc([chat, step("reply", "http.send_request", [600, 120])], "trigger>reply");
    expect(replyStepFor(d).node).toMatchObject({ id: "reply_2", name: "Reply", position: { x: 900, y: 120 } });
  });
});

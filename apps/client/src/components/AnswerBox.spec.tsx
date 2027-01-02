import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AnswerBox, ReplyNote } from "@/components/AnswerBox";
import { getIrEdges, getIrNodes, type IrDocument } from "@/lib/irGraph";
import { useWorkflow } from "@/store/useWorkflow";

const node = (id: string, name: string, node_type = "http.send_request") => ({
  id,
  name,
  node_type,
  type_version: 1,
  parameters: {},
  position: { x: 0, y: 0 },
  metadata: {},
});
const wire = (source_node_id: string, target_node_id: string) => ({
  id: `${source_node_id}-${target_node_id}`,
  source_node_id,
  source_port: 0,
  target_node_id,
  target_port: 0,
  port_type: "main",
});
const REPLY = node("reply", "Reply", "orchestr:respond");

function put(trigger: string, steps: ReturnType<typeof node>[], ...wires: [string, string][]): void {
  const nodes = [node("trigger", "Start", trigger), ...steps];
  const doc = { version: "1", name: "w", nodes, edges: wires.map(([from, to]) => wire(from, to)) };
  useWorkflow.setState({ workflowId: "wf1", workflowJson: doc, workflowIr: structuredClone(doc), lastGeneratedJson: doc, dirty: false });
}
const said = () => screen.getByTestId("answer-box").querySelector("p")!.textContent;

describe("the answer, in a chat's settings", () => {
  it("names the last step, and adds a Reply after it that is opened", async () => {
    put("orchestr:chat", [node("ask", "Answer the question", "orchestr:agent")], ["trigger", "ask"]);
    const opened = vi.fn();
    render(<AnswerBox onOpenStep={opened} />);
    expect(said()).toBe(
      "The visitor gets what the last step returns, Answer the question, once the whole run has ended. To answer earlier, add a Reply step.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Add a Reply step" }));
    for (const mirror of ["workflowJson", "workflowIr"] as const) {
      const doc = useWorkflow.getState()[mirror] as IrDocument;
      expect(getIrNodes(doc).at(-1)).toMatchObject({ id: "reply", node_type: "orchestr:respond", parameters: { answer: "{{ask}}" } });
      expect(getIrEdges(doc).at(-1)).toMatchObject({ source_node_id: "ask", source_port: 0, target_node_id: "reply" });
    }
    expect(useWorkflow.getState().dirty).toBe(true);
    expect(opened).toHaveBeenCalledWith("reply");
    expect(said()).toBe("The visitor gets it from Reply.");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says that the run goes on after a Reply with steps behind it", () => {
    put("orchestr:chat", [REPLY, node("log", "Log it")], ["trigger", "reply"], ["reply", "log"]);
    render(<AnswerBox />);
    expect(said()).toBe("The visitor gets it from Reply, and the run goes on after it.");
  });

  it("says which steps race to be the answer", () => {
    put("orchestr:chat", [node("a", "Ask"), node("b", "Log it")], ["trigger", "a"], ["trigger", "b"]);
    render(<AnswerBox />);
    expect(said()).toBe(
      "Ask and Log it are both last, so the visitor gets the one that ends last. To always give the same one, add a Reply step.",
    );
  });

  it("names every Reply there is", () => {
    put("orchestr:chat", [REPLY, node("sorry", "Say sorry", "orchestr:respond")], ["trigger", "reply"], ["trigger", "sorry"]);
    render(<AnswerBox />);
    expect(said()).toBe("The visitor gets it from Reply or Say sorry, whichever runs first.");
  });
});

it("a workflow others call says when another workflow gets the answer", () => {
  put("orchestr:tool_trigger", [REPLY, node("log", "Log it")], ["trigger", "reply"], ["reply", "log"]);
  render(<AnswerBox />);
  expect(said()).toBe(
    "Whoever calls it gets it from Reply, and the run goes on after it. Another workflow that calls it gets it when the run ends.",
  );
});

it("a workflow nobody waits for has no answer to speak of", () => {
  put("orchestr:webhook", [node("a", "Ask")], ["trigger", "a"]);
  const { container } = render(<AnswerBox />);
  expect(container).toBeEmptyDOMElement();
});

describe("what a Reply step's settings say", () => {
  it.each([
    ["orchestr:chat", "The visitor gets this as soon as the step runs."],
    [
      "orchestr:tool_trigger",
      "An agent or an API call gets this as soon as the step runs. Another workflow that calls this one gets it when the run ends.",
    ],
    ["orchestr:schedule", "Nobody hears this reply. Only a chat, an agent, an API call or another workflow waits for an answer."],
  ])("in a workflow started by %s", (trigger, words) => {
    put(trigger, [REPLY], ["trigger", "reply"]);
    render(<ReplyNote node={REPLY} />);
    expect(screen.getByTestId("reply-note").textContent).toBe(words);
  });

  it("says what becomes of the steps after it, where there are any", () => {
    put("orchestr:chat", [REPLY, node("log", "Log it")], ["trigger", "reply"], ["reply", "log"]);
    render(<ReplyNote node={REPLY} />);
    expect(screen.getByTestId("reply-note").textContent).toBe(
      "The visitor gets this as soon as the step runs. The steps after it go on without them.",
    );
  });
});

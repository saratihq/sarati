import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import * as api from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/lib/useCanvasWorkspace", () => ({ useCanvasWorkspace: () => null }));

const catalogEntry = vi.hoisted(() => vi.fn<() => Promise<NodeTypeEntry | null>>());
vi.mock("@/components/NodeCatalogPanel", async (original) => ({
  ...(await original<typeof import("@/components/NodeCatalogPanel")>()),
  catalogEntryFor: catalogEntry,
}));

const FIELDS: NodeTypeEntry["parameters"] = {
  channel: { type: "SHORT_TEXT", label: "Send to", required: true, description: "A channel or a person." },
  body: { type: "LONG_TEXT", label: "Message" },
  max_results: { type: "NUMBER", label: "How many", min: 1, max: 50 },
  as_bot: { type: "CHECKBOX", label: "As the bot" },
  colour: { type: "STATIC_DROPDOWN", label: "Colour", options: [{ label: "Red", value: "red" }] },
  headers: { type: "JSON", label: "Extra headers" },
};
const FILLED = { channel: "#till", body: "Hi", max_results: 5, as_bot: true, colour: "red", headers: { a: 1 } };

const open = async (node_type: string, parameters: Record<string, unknown>) => {
  catalogEntry.mockResolvedValue(
    node_type.startsWith("orchestr:") ? null : ({ type: node_type, name: "Step", parameters: FIELDS } as unknown as NodeTypeEntry),
  );
  const doc = {
    name: "Alerts",
    nodes: [
      { id: "fetch", name: "Fetch", node_type: "orchestr:code", parameters: { code: "return 1;" } },
      { id: "step", name: "Step", node_type, parameters },
    ],
    edges: [{ id: "e1", source_node_id: "fetch", target_node_id: "step" }],
  };
  useWorkflow.setState({ workflowId: "wf-1", workflowJson: doc, workflowIr: structuredClone(doc) });
  const { container } = render(<IrNodeInspector nodeId="step" onClose={() => {}} />);
  if (!node_type.startsWith("orchestr:")) await screen.findByText("Send to");
  return container;
};
const controls = (within: Element) =>
  [...within.querySelectorAll<HTMLElement>('input, select, textarea, [contenteditable="true"]')];
/** The words a person sees for a field, a star and what only a screen reader hears left out. */
const seen = (label: Element) => {
  const copy = label.cloneNode(true) as Element;
  copy.querySelectorAll(".sr-only, [aria-hidden]").forEach((hidden) => hidden.remove());
  return copy.textContent!.trim();
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  vi.spyOn(api, "listConnections").mockResolvedValue({ connections: [] });
});

describe("IrNodeInspector: a field is called what its visible words say", () => {
  it.each<[string, Record<string, unknown>, string[]]>([
    ["slack.send", FILLED, ["Send to", "Message", "How many", "As the bot", "Colour", "Extra headers"]],
    ["orchestr:if", { left: "a", op: "eq", right: "b" }, ["Left", "Operator", "Right"]],
    ["orchestr:switch", { cases: [{ left: "a", op: "eq", right: "b" }] }, ["Left", "Operator", "Right"]],
    ["orchestr:loop", { items: "[]", item_var: "item" }, ["Mode", "Items", "Item variable"]],
    ["orchestr:loop", { mode: "while", condition: { left: "a", op: "eq", right: "b" }, max_iterations: 3 }, ["Mode", "Left", "Operator", "Right", "Max iterations"]],
    ["orchestr:agent", {}, ["System prompt", "Task / user message", "Model", "Max steps", "Test this agent"]],
    ["orchestr:schedule", { cron: "0 9 1 * *", timezone: "UTC" }, ["Repeats", "Cron expression", "Timezone"]],
    ["orchestr:schedule", { cron: "0 9 * * 1", timezone: "UTC" }, ["Repeats", "Time", "Timezone"]],
    ["orchestr:schedule", { interval_minutes: 5 }, ["Repeats", "Run every (minutes)"]],
    ["orchestr:chat", {}, ["Greeting", "Input placeholder"]],
    ["orchestr:tool_trigger", { inputs: [{ name: "a", type: "string" }] }, ["Name callers see", "What it does", "Required"]],
    ["orchestr:webhook", { verification: { preset: "generic" } }, ["Provider", "Signature header", "Algorithm", "Encoding", "Prefix (optional)", "Signing secret"]],
  ])("in %s with %j", async (type, parameters, words) => {
    const panel = await open(type, parameters);

    for (const control of controls(panel)) expect(control).toHaveAccessibleName();
    const named = [...panel.querySelectorAll<HTMLLabelElement>("label")].filter((label) => label.control);
    expect(named.map(seen)).toEqual(expect.arrayContaining(words));
    for (const label of named) expect(label.control).toHaveAccessibleName(expect.stringContaining(seen(label)));
  });

  it("reaches it when they are pressed, and turns a checkbox over", async () => {
    await open("slack.send", FILLED);

    for (const name of ["Send to", "Message", "How many", "Colour", "Extra headers"]) {
      await userEvent.click(screen.getByText(name));
      expect(document.activeElement).toHaveAccessibleName(name);
    }
    expect(screen.getByRole("checkbox", { name: "As the bot" })).toBeChecked();
    await userEvent.click(screen.getByText("As the bot"));
    expect(screen.getByRole("checkbox", { name: "As the bot" })).not.toBeChecked();
  });

  it("names the code itself, and pressing the word goes into it", async () => {
    await open("orchestr:code", { language: "js", code: "" });
    const code = await screen.findByRole("textbox", { name: "Code" }, { timeout: 3000 });

    expect(code).toHaveAttribute("contenteditable", "true");
    expect(code).toHaveAccessibleDescription("Required");
    await userEvent.click(screen.getByText("Code", { selector: "label" }));
    expect(code).toHaveFocus();
  });

  it("tells one case's fields from another's by the case around them", async () => {
    const one = { left: "a", op: "eq", right: "b" };
    await open("orchestr:switch", { cases: [one, { ...one, left: "c" }] });

    expect(within(screen.getByRole("group", { name: "Case 2" })).getByRole("textbox", { name: "Left" })).toHaveValue("c");
  });

  it("names the switch to an expression after them", async () => {
    await open("slack.send", FILLED);
    await userEvent.click(screen.getByRole("button", { name: "Use an expression for How many" }));

    expect(screen.getByRole("textbox", { name: "How many" })).toHaveValue("5");
    expect(screen.getByRole("button", { name: "Use a fixed value for How many" })).toBeInTheDocument();
  });

  it("says which must be filled in, without the star", async () => {
    await open("slack.send", FILLED);

    expect(screen.getByRole("textbox", { name: "Send to" })).toHaveAttribute("aria-required", "true");
    expect(screen.getByRole("textbox", { name: "Message" })).not.toHaveAttribute("aria-required");
    expect(screen.getByText("Send to")).toHaveTextContent("Send to *");
  });

  it("names both numbers of a retry, and reads its hint with each", async () => {
    await open("slack.send", { ...FILLED, retry: { maxAttempts: 3, backoffMs: 500 } });
    const attempts = screen.getByRole("spinbutton", { name: "Retry on failure attempts" });
    const wait = screen.getByRole("spinbutton", { name: "ms wait between tries" });

    expect(attempts).toBe(screen.getByTestId("retry-attempts"));
    expect(wait).toBe(screen.getByTestId("retry-backoff"));
    const hint = screen.getByText(/^Up to 3 tries in all/).textContent!;
    expect(attempts).toHaveAccessibleDescription(hint);
    expect(wait).toHaveAccessibleDescription(hint);
  });
});

describe("IrNodeInspector: what is said under a field is read with it", () => {
  const field = (role: string, name: string) => screen.getByRole(role, { name });

  it("its description, and its range before that", async () => {
    await open("slack.send", FILLED);

    expect(field("textbox", "Send to")).toHaveAccessibleDescription("A channel or a person.");
    expect(field("spinbutton", "How many")).toHaveAccessibleDescription("Allowed range 1–50.");
    expect(field("textbox", "Message")).not.toHaveAccessibleDescription();
  });

  it("an error while it is there, in the order of the page", async () => {
    await open("slack.send", FILLED);
    const box = screen.getByRole("textbox", { name: "Send to" });

    await userEvent.clear(box);
    await waitFor(() => expect(box).toHaveAccessibleDescription("Required A channel or a person."));
    await userEvent.type(box, "#a");
    expect(box).toHaveAccessibleDescription("A channel or a person.");
    expect(box.getAttribute("aria-describedby")).toBe(screen.getByText("A channel or a person.").id);
  });

  it("JSON that isn't finished", async () => {
    await open("slack.send", FILLED);
    const box = screen.getByRole("textbox", { name: "Extra headers" });
    fireEvent.change(box, { target: { value: '{"a"' } });

    expect(box).toHaveAccessibleDescription("Not valid JSON yet. The last valid value is still in use.");
  });

  it("why a test of the agent failed, which comes into view too, but not what it answered", async () => {
    const shown: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      shown.push(this);
    };
    const test = vi.spyOn(api, "testAgentStep").mockRejectedValueOnce(new Error("No key for Claude."));
    try {
      await open("orchestr:agent", { input: "Hi" });
      const task = screen.getByRole("textbox", { name: "Test this agent" });
      await userEvent.type(task, "{Enter}");
      const failure = await screen.findByTestId("agent-test-error");

      expect(task).toHaveAccessibleDescription(expect.stringMatching(/No key for Claude\.$/));
      expect(shown).toContain(failure);

      test.mockResolvedValueOnce({ outputs: { step: { text: "A long answer" } } } as unknown as Awaited<ReturnType<typeof api.testAgentStep>>);
      await userEvent.type(task, "{Enter}");
      expect(await screen.findByTestId("agent-test-answer")).toHaveTextContent("A long answer");
      expect(task).toHaveAccessibleDescription(expect.not.stringMatching(/A long answer|No key/));
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("a condition without a value to test, with that value and no other", async () => {
    await open("orchestr:if", { left: "", op: "eq", right: "b" });

    expect(field("textbox", "Left")).toHaveAccessibleDescription("Set the value this condition tests.");
    expect(field("textbox", "Right")).not.toHaveAccessibleDescription();
  });
});

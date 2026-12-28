import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listTriggerCatalog, type NodeTypeEntry, type TriggerCatalogEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useWorkflow } from "@/store/useWorkflow";
import { fieldNamed } from "@/components/StepField.testing";

vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<object>()), listTriggerCatalog: vi.fn() }));
vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");
const catalogEntry = vi.mocked(catalogEntryFor);

const MESSAGE = "📰 {{story.title}}\n{{story.url}}\n_Disclose you maintain Sarati._";

const entry = (parameters: NodeTypeEntry["parameters"]): NodeTypeEntry =>
  ({ type: "slack.send_channel_message", name: "Send message", parameters }) as NodeTypeEntry;

function seedNode(parameters: Record<string, unknown>): void {
  const doc = {
    version: "1",
    name: "long text",
    nodes: [
      {
        id: "alert",
        name: "alert",
        node_type: "slack.send_channel_message",
        type_version: 1,
        parameters,
        position: { x: 0, y: 0 },
        metadata: {},
      },
    ],
    edges: [],
  };
  // Both documents: an edit is refused unless the store holds an IR doc on each side.
  useWorkflow.setState({ workflowId: null, workflowJson: doc, workflowIr: structuredClone(doc) });
}

const storedParams = (): Record<string, unknown> => {
  const doc = useWorkflow.getState().workflowJson as { nodes: Array<{ parameters: Record<string, unknown> }> };
  return doc.nodes[0]!.parameters;
};

/** The field called `name`, once the catalog schema has landed and settled the control it renders as. */
async function fieldOnceTyped(name: string, tag: string): Promise<HTMLElement> {
  await waitFor(() => expect(screen.getByLabelText(fieldNamed(name)).tagName).toBe(tag));
  return screen.getByLabelText(fieldNamed(name));
}

beforeEach(() => {
  catalogEntry.mockResolvedValue(entry({ text: { type: "LONG_TEXT", label: "Message", required: true } }));
  seedNode({ text: MESSAGE });
});

describe("IrNodeInspector long-text props", () => {
  it("renders a LONG_TEXT prop as a textarea that keeps the value's newlines", async () => {
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);

    // An <input> sanitises `\n` out of its value, so the field would show a flattened message.
    const field = await fieldOnceTyped("Message", "TEXTAREA");
    expect((field as HTMLTextAreaElement).value).toBe(MESSAGE);
  });

  it("round-trips a multi-line edit back into the document", async () => {
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    const field = await fieldOnceTyped("Message", "TEXTAREA");

    await userEvent.type(field, "{enter}one more line");

    expect(storedParams().text).toBe(`${MESSAGE}\none more line`);
  });

  it("leaves a short-text prop on the single-line input", async () => {
    catalogEntry.mockResolvedValue(entry({ threadTs: { type: "SHORT_TEXT", label: "Thread" } }));
    seedNode({ threadTs: "1710304378.475129" });
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);

    expect((await fieldOnceTyped("Thread", "INPUT")).tagName).toBe("INPUT");
  });
});

describe("a field's help text", () => {
  it.each([
    ["URL", "URL", false],
    ["Method", "method.", false],
    ["Body", "A JSON request body.", true],
  ])("under %s: %s", async (label, description, shown) => {
    catalogEntry.mockResolvedValue(entry({ text: { type: "LONG_TEXT", label, description } }));
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await fieldOnceTyped(label, "TEXTAREA");

    expect(screen.getByText(label, { exact: true, selector: "label" })).toBeInTheDocument();
    expect(screen.queryByText(description, { exact: true, selector: "p" }) !== null).toBe(shown);
  });
});

describe("IrNodeInspector: a field that is emptied", () => {
  /** The step's parameters as a save sends them. */
  const sent = () => JSON.parse(JSON.stringify(storedParams())) as Record<string, unknown>;
  const open = (type: string, value: unknown, over: Partial<NodeTypeEntry["parameters"][string]> = {}) => {
    catalogEntry.mockResolvedValue(entry({ field: { type, label: "Field", ...over } }));
    seedNode({ other: "kept", field: value });
    return render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
  };
  const field = async () => {
    await screen.findByText(/^Field( \*)?$/);
    return screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>(fieldNamed("Field"));
  };
  const hint = () => screen.queryByTestId("json-param-hint-field")?.textContent ?? null;

  it.each([
    ["NUMBER", 30],
    ["INTEGER", 30],
    ["JSON", { "X-Old": "1" }],
    ["OBJECT", { a: 1 }],
    ["ARRAY", ["a"]],
    ["DATE_TIME", "2026-12-22T09:00:00Z"],
    ["FILE", "{{trigger.file}}"],
  ])("of kind %s is not set, so its default applies", async (type, value) => {
    open(type, value);
    await userEvent.clear(await field());
    expect(sent()).toEqual({ other: "kept" });
    expect(await field()).toHaveValue(type === "NUMBER" || type === "INTEGER" ? null : "");
  });

  it.each(["SHORT_TEXT", "LONG_TEXT", "STRING"])("of kind %s holds the empty text, which can be meant", async (type) => {
    open(type, "Hello");
    await userEvent.clear(await field());
    expect(sent()).toEqual({ other: "kept", field: "" });
  });

  it.each([
    ["NUMBER", 30],
    ["JSON", { a: 1 }],
  ])("of kind %s says Required when it is", async (type, value) => {
    open(type, value, { required: true });
    const input = await field();
    expect(screen.queryByText("Required")).not.toBeInTheDocument();
    await userEvent.clear(input);
    expect(screen.getByText("Required")).toBeInTheDocument();
  });

  it("only of spaces is as empty", async () => {
    open("JSON", { a: 1 });
    fireEvent.change(await field(), { target: { value: " \n " } });
    expect(sent()).toEqual({ other: "kept" });
    expect(hint()).toBeNull();
  });

  it("is empty when the step is opened again too, and shows what to enter", async () => {
    const { unmount } = open("OBJECT", { a: 1 });
    await userEvent.clear(await field());
    unmount();
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: /optional/i }));
    expect(await field()).toHaveValue("");
    expect(await field()).toHaveAttribute("placeholder", 'Enter a JSON object, e.g. {"key": "value"}');
  });

  it("and that the catalog doesn't type keeps its control, to be filled in again", async () => {
    open("UNKNOWN", { a: 1 });
    const input = await field();
    await userEvent.clear(input);
    expect(sent()).toEqual({ other: "kept" });
    expect(input).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '{"b":2}' } });
    expect(sent()).toEqual({ other: "kept", field: { b: 2 } });
  });

  it("and that only its number made a number field stays one", async () => {
    open("UNKNOWN", 5);
    await userEvent.clear(await field());
    expect(sent()).toEqual({ other: "kept" });
    expect(await field()).toHaveAttribute("type", "number");
  });

  const afterATrigger = () => {
    const { workflowJson } = useWorkflow.getState();
    const { nodes } = workflowJson as { nodes: Array<Record<string, unknown>> };
    const trigger = { ...nodes[0], id: "trigger", name: "Trigger", node_type: "orchestr:trigger", parameters: {} };
    const wire = { source_node_id: "trigger", target_node_id: "alert", source_port: 0, target_port: 0, port_type: "main" };
    const doc = { ...workflowJson, nodes: [...nodes, trigger], edges: [wire] };
    useWorkflow.setState({ workflowJson: doc, workflowIr: structuredClone(doc) });
  };

  it.each(["NUMBER", "CHECKBOX", "JSON"])("of kind %s is not set when it is an expression that is emptied", async (type) => {
    open(type, "{{trigger.n}}");
    act(afterATrigger);
    await screen.findByRole("button", { name: "Use a fixed value for Field" });
    await userEvent.clear(await field());
    expect(sent()).toEqual({ other: "kept" });
  });

  it.each(["NUMBER", "JSON"])("of kind %s is not set when its expression is deleted key by key, and stays the box it was", async (type) => {
    open(type, "{{trigger.n}}", { required: true });
    act(afterATrigger);
    await screen.findByRole("button", { name: "Use a fixed value for Field" });
    const box = await field();
    await userEvent.type(box, "{Backspace>13/}");
    expect(await field()).toBe(box);
    expect(box).toHaveFocus();
    expect(sent()).toEqual({ other: "kept" });
    expect(screen.getByText("Required")).toBeInTheDocument();
  });

  it.each([
    ["JSON", '"{{trigger.n}}"'],
    // Its options can't be loaded here, so it is typed into.
    ["DROPDOWN", "{{trigger.n}}"],
  ])("of kind %s stays the box it was while an expression is typed into it", async (type, typed) => {
    open(type, "x");
    act(afterATrigger);
    await screen.findByRole("button", { name: "Use an expression for Field" });
    const box = await field();
    await userEvent.clear(box);
    await userEvent.type(box, typed.replaceAll("{", "{{"));
    expect(await field()).toBe(box);
    expect(box).toHaveFocus();
    expect(box).toHaveValue(typed);
    expect(sent()).toEqual({ other: "kept", field: "{{trigger.n}}" });
  });

  it.each([
    ["NUMBER", "{"],
    ["CHECKBOX", "{"],
  ])("of kind %s shows what is left of an expression when the step is opened again", async (type, left) => {
    open(type, left);
    act(afterATrigger);
    await screen.findByRole("button", { name: "Use a fixed value for Field" });
    expect(await field()).toHaveValue(left);
  });

  it.each([
    ["JSON", '{ "X-A": "1" }', { "X-A": "1" }],
    ["ARRAY", '[1, "b"]', [1, "b"]],
    ["JSON", "[1] is plain text", "[1] is plain text"],
    ["JSON", "7", "7"],
    ["JSON", "null", "null"],
    ["OBJECT", '{"X-A": "Bearer {{trigger.n}}"}', { "X-A": "Bearer {{trigger.n}}" }],
    ["JSON", '{"n": {{trigger.n}}}', '{"n": {{trigger.n}}}'],
    ["DROPDOWN", '{"a":1}', '{"a":1}'],
  ])("of kind %s holds what %s means when it is typed over an expression, in the same box and as typed", async (type, typed, held) => {
    open(type, "{{trigger.h}}");
    act(afterATrigger);
    await screen.findByRole("button", { name: "Use a fixed value for Field" });
    const box = await field();
    await userEvent.clear(box);
    await userEvent.type(box, typed.replace(/[{[]/g, "$&$&"));
    expect(sent()).toEqual({ other: "kept", field: held });
    expect(await field()).toBe(box);
    expect(box).toHaveFocus();
    expect(box).toHaveValue(typed);
  });

  it("of plain text holds JSON as the text it is", async () => {
    open("LONG_TEXT", "x");
    fireEvent.change(await field(), { target: { value: '{"a":1}' } });
    expect(sent()).toEqual({ other: "kept", field: '{"a":1}' });
  });

  it("shows its own value, not the JSON typed into its expression box, once something else changes it", async () => {
    open("JSON", "{{trigger.h}}");
    act(afterATrigger);
    await screen.findByRole("button", { name: "Use a fixed value for Field" });
    fireEvent.change(await field(), { target: { value: '{ "a": 1 }' } });
    act(() => useWorkflow.getState().updateIrNode("alert", { parameters: { other: "kept", field: { b: 2 } } }));
    expect(await field()).toHaveValue('{"b":2}');
  });

  it.each([
    ['{"a":1}', { a: 1 }],
    ["plain", "plain"],
  ])("stored as the text %s goes back from an expression as what it means", async (text, held) => {
    open("JSON", text);
    act(afterATrigger);
    await userEvent.click(await screen.findByRole("button", { name: "Use an expression for Field" }));
    await userEvent.click(screen.getByRole("button", { name: "Use a fixed value for Field" }));
    expect(sent()).toEqual({ other: "kept", field: held });
  });

  const textHint = () => screen.queryByTestId("json-text-hint-field")?.textContent ?? null;
  const QUOTES = "Put quotes around {{trigger.n}}, or the step gets all of this as text, not as JSON. In quotes, a number stays a number.";
  const NOT_YET = "Not valid JSON yet, so the step gets this as text.";

  it.each([
    ["an object that lacks quotes around a reference", '{"n": {{trigger.n}}}', QUOTES],
    ["one that has them around another", '{"a": "\\"{{trigger.a}}\\"", "n": {{trigger.n}}}', QUOTES],
    ["a list that lacks them", "[{{trigger.n}}, 2]", QUOTES],
    ["an object that isn't finished", '{"n": "{{trigger.n}}"', NOT_YET],
    ["one that lacks more than quotes", '{"n": Hi {{trigger.n}}}', NOT_YET],
    ["one with a reference for a name, which isn't filled in", '{"a": 1, {{trigger.k}}: 2}', NOT_YET],
    ["one with a reference right after a number", '{"n": 1{{trigger.n}}}', NOT_YET],
    ["one whose ?? text has a } in it, which ends the reference", '{"n": {{trigger.n ?? "a}b"}}}', NOT_YET],
    ["a ?? number without quotes around", '{"n": {{trigger.n ?? 0}}}', QUOTES.replace("trigger.n", "trigger.n ?? 0")],
    ["a ?? text that lacks only the quotes around", '{"n": {{trigger.n ?? \\"none\\"}}}', QUOTES.replace("trigger.n", 'trigger.n ?? \\"none\\"')],
    ["a finished one with a ?? text", '{"n": "{{trigger.n ?? \\"none\\"}}"}', null],
    ["a finished one", '{"n": "{{trigger.n}}"}', null],
    ["one expression", "{{trigger.n}}", null],
    ["the start of one", "{", null],
    ["plain text", "Hi {{trigger.n}} [1]", null],
  ])("whose expression box holds %s says what the step gets", async (_, typed, said) => {
    open("JSON", "{{trigger.h}}");
    act(afterATrigger);
    await screen.findByRole("button", { name: "Use a fixed value for Field" });
    fireEvent.change(await field(), { target: { value: typed } });
    expect(textHint()).toBe(said);
  });

  it.each([
    ["without quotes around", '{"n": {{trigger.n ?? "none"}}}', '"{{trigger.n ?? \\"none\\"}}"', true, { n: '{{trigger.n ?? "none"}}' }],
    ["in the middle of a text", '{"n": "To {{trigger.n ?? "none"}}!"}', '{{trigger.n ?? \\"none\\"}}', false, { n: 'To {{trigger.n ?? "none"}}!' }],
    ["after one that is right", '["{{trigger.a}}", {{trigger.n ?? ""}}]', '"{{trigger.n ?? \\"\\"}}"', true, ["{{trigger.a}}", '{{trigger.n ?? ""}}']],
    ["with a backslash in it", '[{{trigger.n ?? "C:\\new"}}]', '"{{trigger.n ?? \\"C:\\\\new\\"}}"', true, ['{{trigger.n ?? "C:\\new"}}']],
  ])("that holds a ?? text %s says what to write, and that works when pasted", async (_, typed, instead, addsQuotes, becomes) => {
    open("JSON", "{{trigger.h}}");
    act(afterATrigger);
    await screen.findByRole("button", { name: "Use a fixed value for Field" });
    fireEvent.change(await field(), { target: { value: typed } });
    const reference = /\{\{trigger\.n[^}]+\}\}/.exec(typed)![0];
    expect(textHint()).toBe(
      `Write ${reference} as ${instead}, or the step gets all of this as text, not as JSON.${addsQuotes ? " In quotes, a number stays a number." : ""}`,
    );
    fireEvent.change(await field(), { target: { value: typed.replace(reference, () => instead) } });
    expect(sent()).toEqual({ other: "kept", field: becomes });
    expect(textHint()).toBeNull();
  });

  it.each([
    ["JSON", "expression", "{{trigger.n}}"],
    ["OBJECT", "expression", "{{trigger.n}}"],
    ["JSON", "JSON", "1"],
    ["OBJECT", "JSON", "1"],
  ])("of kind %s saved as a text that is JSON says so in its %s box, and makes it JSON only when asked", async (type, box, value) => {
    const text = `{"X-A":"${value}"}`;
    open(type, text);
    await field();
    expect(screen.queryByTestId("json-param-field") === null).toBe(box === "expression");
    expect(textHint()).toBe("The step gets this as text, not as JSON. Use it as JSON");
    expect(hint()).toBeNull();
    expect(sent()).toEqual({ other: "kept", field: text });
    await userEvent.click(screen.getByRole("button", { name: "Use it as JSON" }));
    expect(sent()).toEqual({ other: "kept", field: { "X-A": value } });
    expect(textHint()).toBeNull();
    expect(await field()).toHaveFocus();
  });

  const longNumber = (n: string) => `Put quotes around ${n}, or its last digits change.`;
  const inAName = (reference: string) => `A reference in a name isn't filled in: ${reference} is sent as it stands.`;

  describe.each(["JSON", "expression"])("in its %s box", (box) => {
    it.each([
      ["a number too long to keep its digits", '{"id": 12345678901234567890}', longNumber("12345678901234567890")],
      ["a negative one in a list, after others that stay", "[1, 9007199254740992, -9007199254740993]", longNumber("-9007199254740993")],
      ["one of over 21 digits", "[1234567890123456789012]", longNumber("1234567890123456789012")],
      ["long numbers that stay as they are", "[12345678901234567000, 1000000000000000000000000, 9007199254740991]", null],
      ["one in quotes", '{"id": "12345678901234567890", "12345678901234567891": 1}', null],
      ["a long fraction and an exponent", "[0.12345678901234567890, 1234567890123456789.5, 12345678901234567890e2]", null],
      ["a reference in a name", '{"{{trigger.k}}": "{{trigger.v}}"}', inAName("{{trigger.k}}")],
      ["one further in, in part of a name", '{"a": [{"x-{{trigger.k}}" : 1}]}', inAName("{{trigger.k}}")],
      ["references in values only", '{"a\\"b": "{{trigger.v}}", "c": ["{{trigger.w}}", ": {{trigger.x}}"]}', null],
      ["both", '{"{{trigger.k}}": 12345678901234567890}', `${longNumber("12345678901234567890")} ${inAName("{{trigger.k}}")}`],
    ])("%s", async (_, typed, said) => {
      open("JSON", { a: 1 });
      act(afterATrigger);
      if (box === "expression") await userEvent.click(await screen.findByRole("button", { name: "Use an expression for Field" }));
      fireEvent.change(await field(), { target: { value: typed } });
      expect(screen.queryByTestId("json-param-field") === null).toBe(box === "expression");
      expect(sent()).toEqual({ other: "kept", field: JSON.parse(typed) });
      expect(await field()).toHaveValue(typed);
      expect(textHint()).toBe(said);
    });
  });

  it("saved as a text that is JSON names the number that would change before it is made JSON, and no name, which a text fills in", async () => {
    open("JSON", '{"{{trigger.k}}":12345678901234567890}');
    await field();
    expect(textHint()).toBe(`The step gets this as text, not as JSON. ${longNumber("12345678901234567890")} Use it as JSON`);
  });

  it("holds a long number that isn't JSON yet as the text it is, digits and all", async () => {
    open("JSON", "{{trigger.h}}");
    act(afterATrigger);
    await screen.findByRole("button", { name: "Use a fixed value for Field" });
    fireEvent.change(await field(), { target: { value: '{"id": 12345678901234567890' } });
    expect(textHint()).toBe(NOT_YET);
  });

  it("says it in the expression box too, and only once where the text is of the wrong shape", async () => {
    open("OBJECT", "[1]");
    act(afterATrigger);
    await field();
    expect(hint()).toContain("Enter a JSON object");
    expect(textHint()).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "Use an expression for Field" }));
    expect(textHint()).toContain("The step gets this as text");
    await userEvent.click(screen.getByRole("button", { name: "Use it as JSON" }));
    expect(sent()).toEqual({ other: "kept", field: [1] });
  });

  it.each(["LONG_TEXT", "DROPDOWN"])("of kind %s holds JSON as text without a word", async (type) => {
    open(type, "{{trigger.h}}");
    act(afterATrigger);
    fireEvent.change(await field(), { target: { value: '{"a":1}' } });
    expect(sent()).toEqual({ other: "kept", field: '{"a":1}' });
    expect(textHint()).toBeNull();
  });

  it("shows an expression no earlier step is left for, and goes back to a fixed value from it", async () => {
    open("NUMBER", "{{trigger.n}}");
    expect(await field()).toHaveValue("{{trigger.n}}");
    await userEvent.click(screen.getByRole("button", { name: "Use a fixed value for Field" }));
    expect(sent()).toEqual({ other: "kept" });
    expect(await field()).toHaveValue(null);
  });

  /** Makes the workflow as it is now what Undo goes back to. */
  const settle = () => useWorkflow.getState().startFromTemplate(useWorkflow.getState().workflowJson!, "any");

  it("shows its expression again after an Undo of the way back to a fixed value", async () => {
    open("NUMBER", "{{trigger.n}}");
    act(afterATrigger);
    act(settle);
    await userEvent.click(await screen.findByRole("button", { name: "Use a fixed value for Field" }));
    act(() => useWorkflow.getState().undo());
    expect(sent()).toEqual({ other: "kept", field: "{{trigger.n}}" });
    expect(await field()).toHaveValue("{{trigger.n}}");
  });

  it("of JSON shows the value in use again after an Undo, and nothing after a Redo", async () => {
    open("JSON", { "X-Old": "1" });
    act(settle);
    await userEvent.clear(await field());
    act(() => useWorkflow.getState().undo());
    expect(sent()).toEqual({ other: "kept", field: { "X-Old": "1" } });
    expect(await field()).toHaveValue('{\n  "X-Old": "1"\n}');
    act(() => useWorkflow.getState().redo());
    expect(await field()).toHaveValue("");
  });

  it("is not set when a number goes back from an expression to a fixed value", async () => {
    open("NUMBER", "{{trigger.n}}");
    act(afterATrigger);
    await userEvent.click(await screen.findByRole("button", { name: "Use a fixed value for Field" }));
    expect(sent()).toEqual({ other: "kept" });
    expect(await field()).toHaveValue(null);
  });
});

describe("IrNodeInspector: a trigger's field that is emptied", () => {
  it.each([
    ["JSON", { a: 1 }],
    ["NUMBER", 5],
  ])("of kind %s is not set", async (type, value) => {
    const trigger = { type: "slack.new_message", name: "New message", parameters: { field: { type, label: "Field", required: true } } };
    vi.mocked(listTriggerCatalog).mockResolvedValue({ triggers: [trigger as unknown as TriggerCatalogEntry] });
    seedNode({ other: "kept", field: value });
    act(() => useWorkflow.getState().updateIrNode("alert", { node_type: "slack.new_message", metadata: { trigger: true } }));
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await userEvent.clear(await screen.findByLabelText(fieldNamed("Field")));
    expect(JSON.parse(JSON.stringify(storedParams()))).toEqual({ other: "kept" });
    expect(screen.getByText("Required")).toBeInTheDocument();
  });
});

describe("IrNodeInspector: a trigger the list doesn't have", () => {
  const UNLISTED =
    "This trigger isn't in the list here, so its fields can't be shown. Once its version is live, the workflow's page says whether it works.";
  const opened = () => {
    seedNode({});
    act(() => useWorkflow.getState().updateIrNode("alert", { node_type: "slack.gone", metadata: { trigger: true } }));
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
  };

  it("says so once the list is there, and not that it starts runs", async () => {
    vi.mocked(listTriggerCatalog).mockResolvedValue({ triggers: [] });
    opened();
    expect(screen.queryByText(UNLISTED)).toBeNull();
    expect(await screen.findByText(UNLISTED)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("It starts runs");
  });

  it("isn't said of a list that couldn't be loaded, which can be asked for again", async () => {
    vi.mocked(listTriggerCatalog).mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ triggers: [] });
    opened();
    const retry = await screen.findByRole("button", { name: /retry/i });
    expect(screen.queryByText(UNLISTED)).toBeNull();
    await userEvent.click(retry);
    expect(await screen.findByText(UNLISTED)).toBeInTheDocument();
  });
});

describe("IrNodeInspector: what an app says of a step, a trigger and their fields", () => {
  const LINKED = "Lists [slack mappings](https://support.box.com/1) by https://api.box.com/2.";
  const FIELDS = {
    language: { type: "SHORT_TEXT", label: "Language", required: true, description: "An [ISO code](https://iso.example/639), as in https://box.example/en." },
    hint: { type: "MARKDOWN", description: "**Read** [the guide](https://box.example/guide) first." },
  };
  const helpIsPlain = async () => {
    expect(await screen.findByText("An ISO code, as in https://box.example/en.")).toBeInTheDocument();
    expect(screen.getByText("Read the guide first.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("](");
  };

  it("is shown without links, and a field keeps the address that shows what to type", async () => {
    catalogEntry.mockResolvedValue({ ...entry(FIELDS), description: LINKED });
    seedNode({ language: "en" });
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    expect(await screen.findByText("Lists slack mappings by ….")).toBeInTheDocument();
    await helpIsPlain();
  });

  it("is shown the same way for a trigger, and in the list a trigger is picked from", async () => {
    const trigger = { type: "box.new_file", name: "New file", category: "Box", description: LINKED, parameters: FIELDS };
    vi.mocked(listTriggerCatalog).mockResolvedValue({ triggers: [trigger as unknown as TriggerCatalogEntry] });
    seedNode({ language: "en" });
    act(() => useWorkflow.getState().updateIrNode("alert", { node_type: "box.new_file", metadata: { trigger: true } }));
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    expect(await screen.findByText("Lists slack mappings by ….")).toBeInTheDocument();
    await helpIsPlain();
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    await userEvent.type(screen.getByPlaceholderText(/^Search/), "new file");
    expect(await screen.findAllByText("Lists slack mappings by ….")).toHaveLength(2);
    expect(document.body.textContent).not.toContain("](");
  });
});

describe("IrNodeInspector: JSON that isn't finished", () => {
  const open = async (value: unknown) => {
    catalogEntry.mockResolvedValue(entry({ headers: { type: "JSON", label: "Headers" }, note: { type: "SHORT_TEXT", label: "Note" } }));
    seedNode(value === undefined ? { note: "n" } : { headers: value, note: "n" });
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await screen.findByText("Note");
    const more = screen.queryByRole("button", { name: /optional/i });
    if (more) await userEvent.click(more);
    return screen.getByLabelText("Headers");
  };
  const type = (input: HTMLElement, text: string) => fireEvent.change(input, { target: { value: text } });

  it("says the last valid value is still in use, and keeps saying it after a save", async () => {
    const input = await open({ "X-Old": "1" });
    type(input, '{"X-New":');
    expect(screen.getByTestId("json-param-hint-headers")).toHaveTextContent("Not valid JSON yet. The last valid value is still in use.");
    expect(storedParams().headers).toEqual({ "X-Old": "1" });

    const saved = useWorkflow.getState().workflowJson!;
    useWorkflow.setState({ workflowJson: structuredClone(saved), workflowIr: structuredClone(saved), dirty: false });
    await waitFor(() => expect(input).toHaveValue('{"X-New":'));
    expect(screen.getByTestId("json-param-hint-headers")).toHaveTextContent("The last valid value is still in use.");

    type(input, '{"X-New":"2"}');
    expect(screen.queryByTestId("json-param-hint-headers")).not.toBeInTheDocument();
    expect(storedParams().headers).toEqual({ "X-New": "2" });
  });

  it("keeps the typed text when a save reads the same value back in another order", async () => {
    const input = await open(undefined);
    type(input, '{"bb":1,"a":2}');
    act(() => useWorkflow.getState().updateIrNode("alert", { parameters: { note: "n", headers: { a: 2, bb: 1 } } }));
    expect(input).toHaveValue('{"bb":1,"a":2}');
  });

  it("shows an expression that arrives while it is edited, in the same box and without a warning", async () => {
    const input = await open({ "X-Old": "1" });
    await userEvent.type(input, " ");
    act(() => useWorkflow.getState().updateIrNode("alert", { parameters: { note: "n", headers: "{{trigger.h}}" } }));
    expect(screen.getByLabelText("Headers")).toBe(input);
    expect(input).toHaveFocus();
    expect(input).toHaveValue("{{trigger.h}}");
    expect(screen.queryByTestId("json-param-hint-headers")).not.toBeInTheDocument();

    await userEvent.type(input, "x");
    expect(screen.getByTestId("json-param-hint-headers")).toHaveTextContent("The last valid value is still in use.");
  });

  it("keeps an empty text while its quotes are being filled", async () => {
    const input = await open({ "X-Old": "1" });
    type(input, '""');
    expect(input).toHaveValue('""');
    expect(storedParams().headers).toBeUndefined();
  });

  it("says nothing is set when nothing was", async () => {
    const input = await open(undefined);
    type(input, "{");
    expect(screen.getByTestId("json-param-hint-headers")).toHaveTextContent("Not valid JSON yet. Nothing is set.");
  });
});

describe("IrNodeInspector JSON props holding a bare value", () => {
  const open = async (type: string, value: unknown) => {
    catalogEntry.mockResolvedValue(entry({ body: { type, label: "Body" } }));
    seedNode({ body: value });
    const view = render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    return { ...view, box: await fieldOnceTyped("Body", "TEXTAREA") };
  };

  it.each([
    ["JSON", "42", 42],
    ["OBJECT", "true", true],
    ["ARRAY", "4.5", 4.5],
    // An app's field with no usable type: the value it held made it a JSON field.
    ["unknown", "42", 42],
    ["unknown", "false", false],
  ])("typed into a field of type %s, %s leaves the same box, focused, and is stored as typed", async (type, typed, stored) => {
    const { box } = await open(type, { a: 1 });
    await userEvent.clear(box);
    await userEvent.type(box, typed);

    expect(screen.getByLabelText("Body")).toBe(box);
    expect(box).toHaveFocus();
    expect(box).toHaveValue(typed);
    expect(storedParams().body).toBe(stored);
  });

  it.each([[42], [true], [0], [false]])("shows a stored %s when the step is opened again", async (value) => {
    const { box } = await open("JSON", value);
    expect(box).toHaveValue(String(value));
  });

  it("leaves a number and a checkbox field the controls they are", async () => {
    catalogEntry.mockResolvedValue(entry({ limit: { type: "NUMBER" }, loud: { type: "CHECKBOX" } }));
    seedNode({ limit: 4, loud: true });
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText("Limit")).toHaveAttribute("type", "number"));
    expect(screen.getByLabelText("Loud")).toHaveAttribute("type", "checkbox");
  });
});

describe("IrNodeInspector: what a step does when it fails", () => {
  const WIRE = { id: "e", source_node_id: "helper", source_port: 0, target_node_id: "alert", target_port: 0, port_type: "tool" };
  const HELD = { onError: "continue", retry: { maxAttempts: 3, backoffMs: 500 } };

  const seed = (node_type: string, parameters: Record<string, unknown> = {}, edges: unknown[] = []) => {
    seedNode(parameters);
    const doc = structuredClone(useWorkflow.getState().workflowJson) as { nodes: Record<string, unknown>[]; edges: unknown[] };
    doc.nodes[0]!.node_type = node_type;
    doc.nodes.push({ ...doc.nodes[0], id: "helper", name: "Helper", node_type: "orchestr:agent", parameters: {} });
    doc.edges = edges;
    useWorkflow.setState({ workflowJson: doc, workflowIr: structuredClone(doc) });
  };
  const wire = (edges: unknown[]) =>
    act(() => useWorkflow.setState({ workflowJson: { ...useWorkflow.getState().workflowJson, edges } }));
  const onFailure = () => screen.queryByLabelText("On failure");
  const attempts = () => screen.queryByRole("spinbutton", { name: "Retry on failure attempts" });
  const settled = () => act(async () => {});

  it.each([
    ["slack.send_channel_message", true, true],
    ["orchestr:code", true, true],
    ["orchestr:agent", true, true],
    ["orchestr:call_workflow", true, false],
    ["orchestr:if", false, false],
    ["orchestr:switch", false, false],
    ["orchestr:loop", false, false],
    ["orchestr:wait_for_event", false, false],
    ["orchestr:wait_for_duration", false, false],
    ["orchestr:schedule", false, false],
  ])("%s offers On failure: %s, Retry on failure: %s", async (type, catches, retries) => {
    seed(type);
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await settled();

    expect([onFailure() !== null, attempts() !== null]).toEqual([catches, retries]);
  });

  it("a step that becomes an agent's tool while it is open loses both, and has them back as they were", async () => {
    seed("slack.send_channel_message", HELD);
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await settled();
    expect(attempts()).toHaveValue(3);

    wire([WIRE]);
    expect(screen.getByTestId("agent-tool-fields")).toBeInTheDocument();
    expect([onFailure(), attempts()]).toEqual([null, null]);
    expect(storedParams()).toEqual(HELD);

    wire([]);
    expect(onFailure()).toHaveValue("continue");
    expect(attempts()).toHaveValue(3);
  });

  it("a wired error output takes the place of On failure, and says that the steps there run", async () => {
    const ERROR_WIRE = { ...WIRE, source_node_id: "alert", target_node_id: "helper", port_type: "error" };
    seed("slack.send_channel_message", HELD, [ERROR_WIRE]);
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await settled();
    expect(onFailure()).toBeDisabled();
    expect(onFailure()).toHaveAccessibleDescription(
      "This step's error output is wired, so the steps there run when it fails, and this setting doesn't apply.",
    );

    wire([]);
    expect(onFailure()).toBeEnabled();
    expect(onFailure()).toHaveAccessibleDescription(/^If this step errors, the run keeps going/);
  });

  it("what a step holds where they are hidden stays through an edit, and is no field of its own", async () => {
    seed("slack.send_channel_message", { text: "hi", ...HELD }, [WIRE]);
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await userEvent.type(screen.getByLabelText("Tool name"), "x");

    expect(storedParams()).toEqual({ text: "hi", ...HELD, tool_name: "x" });
    expect(screen.queryByLabelText("onError")).toBeNull();
    expect(screen.queryByLabelText("retry")).toBeNull();
  });

  it.each([
    [
      "slack.send_channel_message",
      "Runs once — set attempts above 1 to retry on failure.",
      "Up to 3 tries in all, then the “On failure” policy applies.",
    ],
    [
      "orchestr:agent",
      "Runs once — set attempts above 1 to ask the model again when a call to it fails. A wrong key or an unknown model fails at once, and tools the agent already used don't run again.",
      "Asks the model again: up to 3 tries in all for each call, then the “On failure” policy applies. A wrong key or an unknown model fails at once, and tools the agent already used don't run again.",
    ],
  ])("%s: the hint counts every try, the first included", async (type, once, thrice) => {
    seed(type);
    render(<IrNodeInspector nodeId="alert" onClose={() => {}} />);
    await settled();
    expect(screen.getByText(once)).toBeInTheDocument();

    fireEvent.change(attempts()!, { target: { value: "3" } });
    expect(storedParams().retry).toMatchObject({ maxAttempts: 3 });
    expect(screen.getByText(thrice)).toBeInTheDocument();
  });
});

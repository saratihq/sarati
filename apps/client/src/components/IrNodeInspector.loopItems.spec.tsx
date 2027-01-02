import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useStepSamples } from "@/store/useStepSamples";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");

const open = async (reader: { node_type: string; parameters: Record<string, unknown> }, field: string) => {
  useWorkflow.getState().resumeDraftIr({
    name: "Digest",
    nodes: [
      { id: "fetch", name: "Fetch", node_type: "orchestr:code", parameters: { code: "return 1;" } },
      { id: "read", name: "Read", ...reader },
    ],
    edges: [{ id: "e1", source_node_id: "fetch", target_node_id: "read" }],
  });
  act(() => useStepSamples.getState().setSample(sampleScopeOf(useWorkflow.getState()), "fetch", { 'say "hi"': "Ana" }));
  render(<IrNodeInspector nodeId="read" onClose={() => {}} />);
  return screen.findByRole<HTMLInputElement>("textbox", { name: field });
};
const openLoop = (items: string) => open({ node_type: "orchestr:loop", parameters: { items, item_var: "item" } }, "Items");
const problem = () => screen.queryByTestId("loop-items-problem")?.textContent ?? null;
const saved = (key: string) =>
  (useWorkflow.getState().workflowJson as { nodes: { parameters: Record<string, unknown> }[] }).nodes[1]!.parameters[key];

/** Picks the reference to `say "hi"` with the caret at `at`. */
const pickAt = async (field: HTMLInputElement, at: number) => {
  act(() => field.setSelectionRange(at, at));
  await userEvent.click(screen.getAllByRole("button", { name: "Insert data from an earlier step" }).at(-1)!);
  await userEvent.click(screen.getByRole("menuitem", { name: /say "hi"/ }));
};

beforeEach(() => {
  vi.mocked(catalogEntryFor).mockResolvedValue({ type: "x", name: "X", parameters: {} } as unknown as NodeTypeEntry);
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
});

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "../../../service/src");
const fromService = (file: string) => import(/* @vite-ignore */ join(SERVICE, file)) as Promise<Record<string, (items: string) => unknown>>;

const LISTS = ['["ana", "ben"]', "[]", "[1]", '["{{a.b}}"]', '["ana", {{a.b}}]', "[{{a.b}}]", '["ana",]', "['ana']", '{"a": 1}', "null", "5", '"ana"', "ana"];
const FALLBACKS = ['["ana", {{a.b ?? "none"}}]', '["{{a.b ?? "none"}}"]', '["{{a.b ?? \\"none\\"}}"]', '{{a.b ?? "none"}}', '[1{{a.b}}]'];
const REFERENCES = ["{{a.b}}", "{{ a.b }}", "{{a}}{{b}}", "x {{a.b}}", "{{a.b}", "{{}}", "{{ }}", "{{a}b}}", "{{{a}}", "{{{a}}}", "{{{{a}}", "{{$account.email}}"];
// A no-break space and a byte order mark, which a copied text can start with, among those a person can type.
const SPACES = ["", " ", "\t", "\u00a0", "\ufeff"];
const ITEMS = [...LISTS, ...FALLBACKS, ...REFERENCES].flatMap((items) => SPACES.map((space) => space + items + space));

describe("a Loop's Items", () => {
  it.each(["", "{{fetch.rows}}", "  {{fetch.rows}} ", '["ana", "ben"]', "[1, 2]", "[]", '["ana", "{{trigger.name}}"]', '[{ "name": "ana" }]'])(
    "says nothing of what a run can go through: %s",
    async (items) => {
      await openLoop(items);
      expect(problem()).toBeNull();
      expect(screen.getByText(/A list from an earlier step/)).toBeInTheDocument();
    },
  );

  it.each(["ana, ben", '["ana", "ben"', "['ana', 'ben']", "{{a.x}}{{b.y}}", "rows: {{fetch.rows}}", '{ "name": "ana" }', '{ "name": {{fetch.rows}} }', "5"])(
    "says at once that it is no list: %s",
    async (items) => {
      await openLoop(items);
      expect(problem()).toBe('Not a list yet, so a run fails here. Write one as ["ana", "ben"], or pick one with the { } button.');
      expect(screen.queryByText(/A list from an earlier step/)).toBeNull();
    },
  );

  it("names the reference that lacks its quotes", async () => {
    await openLoop('["ana", {{trigger.name}}]');
    expect(problem()).toBe("Put quotes around {{trigger.name}}, or this isn't a list and a run fails here.");
  });

  it.each([
    ['["ana", {{fetch.gone ?? "ben"}}]', '"{{fetch.gone ?? \\"ben\\"}}"'],
    ['["ana", "{{fetch.gone ?? "ben"}}"]', '{{fetch.gone ?? \\"ben\\"}}'],
  ])("says what to write for a ?? text, and that is a list with it once pasted: %s", async (items, instead) => {
    const reference = '{{fetch.gone ?? "ben"}}';
    const field = await openLoop(items);
    expect(problem()).toBe(`Write ${reference} as ${instead}, or this isn't a list and a run fails here.`);
    fireEvent.change(field, { target: { value: items.replace(reference, () => instead) } });
    expect(problem()).toBeNull();
    expect(JSON.parse(saved("items") as string)).toEqual(["ana", reference]);
    expect(screen.getByTestId("ref-preview").textContent).toBe('→ ["ana", "ben"]');
  });

  it.each(["[{{fetch.rows}}]", " [ {{fetch.rows}} ]"])("says to take the brackets off a reference alone in them: %s", async (items) => {
    await openLoop(items);
    expect(problem()).toBe("Not a list yet, so a run fails here. Remove the brackets to go through {{fetch.rows}}.");
  });

  it("speaks up exactly where the service has no list to go through", async () => {
    // It loads esbuild, which refuses to run in jsdom.
    vi.doMock(join(SERVICE, "compiler/code-node.ts"), () => ({ toDagCodeNode: vi.fn() }));
    const { listWrittenIn } = await fromService("compiler/compile-ir-dag.ts");
    const { wholeReference } = await fromService("runtime/reference-scan.ts");
    const field = await openLoop("start");
    const hasList = ITEMS.map((items) => [items, Boolean(listWrittenIn!(items) ?? wholeReference!(items))]);
    const isQuiet = ITEMS.map((items) => {
      fireEvent.change(field, { target: { value: items } });
      return [items, problem() === null];
    });

    expect(isQuiet).toEqual(hasList);
    expect(new Set(hasList.map(([, has]) => has)).size).toBe(2);
  });

  it("stops saying so once the list is whole, and keeps it as it was typed", async () => {
    const field = await openLoop('["ana"');
    expect(problem()).not.toBeNull();
    fireEvent.change(field, { target: { value: '["ana"]' } });

    expect(problem()).toBeNull();
    expect(saved("items")).toBe('["ana"]');
  });
});

describe("a name with a quote in it, picked from the list", () => {
  it("keeps a written list a list", async () => {
    await pickAt(await openLoop('["ana", ""]'), 9);

    expect(JSON.parse(saved("items") as string)).toEqual(["ana", '{{fetch.say "hi"}}']);
    expect(problem()).toBeNull();
  });

  it("is read with its \\ in a plain text, where a run does so too", async () => {
    const parameters = { body: { type: "LONG_TEXT", label: "Body", required: true } };
    vi.mocked(catalogEntryFor).mockResolvedValue({ type: "x", name: "X", parameters } as unknown as NodeTypeEntry);
    await open({ node_type: "slack.send", parameters: { body: 'To {{fetch.say \\"hi\\"}}!' } }, "Body");
    expect(screen.getByTestId("ref-preview").textContent).toBe("→ To !");
  });

  it("stands as it is where Items are that reference alone", async () => {
    await pickAt(await openLoop(""), 0);
    expect(saved("items")).toBe('{{fetch.say "hi"}}');
  });

  it.each([
    ["keeps a JSON field JSON", "JSON", { to: "" }, 7, { to: '{{fetch.say "hi"}}' }],
    ["stands as it is in a text that only looks like JSON", "LONG_TEXT", "[alert] ", 8, '[alert] {{fetch.say "hi"}}'],
  ])("%s", async (_, type, text, at, kept) => {
    const parameters = { body: { type, label: "Body", required: true } };
    vi.mocked(catalogEntryFor).mockResolvedValue({ type: "x", name: "X", parameters } as unknown as NodeTypeEntry);
    const opening = open({ node_type: "slack.send", parameters: { body: type === "JSON" ? "" : text } }, "Body");
    await screen.findByRole("textbox", { name: "Body" });
    const fx = screen.queryByRole("button", { name: "Use an expression for Body" });
    if (fx) await userEvent.click(fx);
    const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Body" });
    if (typeof text !== "string") fireEvent.change(field, { target: { value: JSON.stringify(text) } });
    await opening;
    await pickAt(field, at);

    expect(saved("body")).toEqual(kept);
    expect(screen.getByTestId("ref-preview").textContent).toBe(`→ ${typeof text === "string" ? "[alert] Ana" : '{"to":"Ana"}'}`);
  });
});

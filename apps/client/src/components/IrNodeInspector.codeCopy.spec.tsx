import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useStepSamples } from "@/store/useStepSamples";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/components/CodeMirrorEditor", () => ({ default: () => null }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");

/** Outputs whose keys need care, each beside one a wrong reading would hit. */
const OUTPUTS: Array<Record<string, unknown>> = [
  { "user.name": "dot", user: { name: "below" } },
  { "first name": "space", first: "word", "content-type": "hyphen", content: 7 },
  { "it's": "quote", 'a"b': "double quote", "a\\b": "backslash", "a}b": "brace", "a`${b}": "template" },
  { "x[0]": "bracket", x: ["item"], 0: "number", "ana@acme.com": "address" },
  { " city ": "spaces", city: "plain", "No.": "dot at the end", No: "no dot", größe: "letters" },
  { "app.v1": { id: "in a dotted key" }, "": { name: "in a key without a name" }, name: "beside it" },
];

const open = async (upstream: { id: string; node_type: string }, reader: string, output: unknown) => {
  useWorkflow.getState().resumeDraftIr({
    name: "Digest",
    nodes: [
      { name: "Fetch", parameters: {}, ...upstream },
      { id: "read", name: "Read", node_type: reader, parameters: reader === "orchestr:code" ? { code: "return 1;" } : { text: "" } },
    ],
    edges: [{ id: "e1", source_node_id: upstream.id, target_node_id: "read" }],
  });
  const key = upstream.node_type === "orchestr:webhook" ? "trigger" : upstream.id;
  act(() => useStepSamples.getState().setSample(sampleScopeOf(useWorkflow.getState()), key, output));
  render(<IrNodeInspector nodeId="read" onClose={() => {}} />);
};

/** Every reference the Code step offers to copy, with the preview it promises. */
const copiedFrom = async () => {
  const buttons = within(await screen.findByTestId("code-upstream-refs")).getAllByRole("button");
  const found: Array<{ code: string; title: string }> = [];
  for (const button of buttons) {
    await userEvent.click(button);
    found.push({ code: await navigator.clipboard.readText(), title: button.title });
  }
  return found;
};

const run = (code: string, scope: { steps?: unknown; trigger?: unknown }) =>
  new Function("steps", "trigger", `return ${code};`)(scope.steps, scope.trigger) as unknown;

/** Everything in `value` that is offered: itself, and what each of its objects holds. */
const allIn = (value: unknown): unknown[] =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? [value, ...Object.values(value).flatMap(allIn)] : [value];

beforeEach(() => {
  const parameters: NodeTypeEntry["parameters"] = { text: { type: "SHORT_TEXT", label: "Message", required: true } };
  vi.mocked(catalogEntryFor).mockResolvedValue({ type: "slack.send", name: "Send", parameters } as NodeTypeEntry);
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
  userEvent.setup();
});

describe("what a Code step offers to copy", () => {
  it.each(OUTPUTS.map((output) => [Object.keys(output).join("  "), output]))("reads that very value: %s", async (_, output) => {
    await open({ id: "fetch", node_type: "orchestr:code" }, "orchestr:code", output);

    const read = (await copiedFrom()).map(({ code }) => run(code, { steps: { fetch: output } }));

    expect(read).toEqual(allIn(output));
  });

  it("reads the trigger's", async () => {
    await open({ id: "hook", node_type: "orchestr:webhook" }, "orchestr:code", { "first name": "Ana" });
    expect((await copiedFrom()).map(({ code }) => code)).toEqual(["trigger", 'trigger["first name"]']);
  });

  it("reads a step whose id isn't a plain name", async () => {
    await open({ id: "fetch-rows", node_type: "orchestr:code" }, "orchestr:code", { user: { name: "Ana" } });
    expect((await copiedFrom()).map(({ code }) => code)).toEqual([
      'steps["fetch-rows"]',
      'steps["fetch-rows"].user',
      'steps["fetch-rows"].user.name',
    ]);
  });
});

it("a field's picker offers no key without a name, which a reference can't write", async () => {
  await open({ id: "fetch", node_type: "orchestr:code" }, "slack.send", { "": { name: "inside" }, name: "beside it", "first name": "Ana" });
  await screen.findByRole("textbox", { name: "Message" });
  await userEvent.click(screen.getByRole("button", { name: "Insert data from an earlier step" }));

  expect(screen.getAllByRole("menuitem").map((row) => row.textContent)).toEqual(["Entire output", '.name"beside it"', '.first name"Ana"']);
});

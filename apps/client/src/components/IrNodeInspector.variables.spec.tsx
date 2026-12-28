import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import type { Variable } from "@/api/variables";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useStepSamples } from "@/store/useStepSamples";
import { useStepVariables } from "@/store/useStepVariables";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("./CodeMirrorEditor", () => ({ default: () => null }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");

const variable = (name: string, default_value: Variable["default_value"], type: Variable["type"] = "text"): Variable => ({ name, type, default_value, values: {} });
const VARIABLES = [variable("channel", "#test-orders"), variable("max_orders", 5, "number"), variable("region", null), variable("signature", "")];

const typed = (text: string) => act(() => useWorkflow.getState().updateIrNode("send", { parameters: { text } }));

async function open({ variables = VARIABLES as Variable[] | null, step = "send", earlier = true, parameters = {} as NodeTypeEntry["parameters"] } = {}) {
  const fields: NodeTypeEntry["parameters"] = { text: { type: "SHORT_TEXT", label: "Message", required: true }, ...parameters };
  vi.mocked(catalogEntryFor).mockResolvedValue({ type: "slack.send", name: "Send", parameters: fields } as NodeTypeEntry);
  useStepVariables.setState({ variables });
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
  useWorkflow.getState().resumeDraftIr({
    name: "Digest",
    nodes: [
      { id: "fetch", name: "Fetch", node_type: "orchestr:code", parameters: { code: "return 1;" } },
      { id: "send", name: "Send", node_type: "slack.send", parameters: { text: "" } },
      { id: "count", name: "Count", node_type: "orchestr:code", parameters: { code: "return 1;" } },
      { id: "each", name: "Each", node_type: "orchestr:loop", parameters: { mode: "items", items: "" } },
    ],
    edges: earlier ? ["send", "count", "each"].map((id) => ({ id: `e-${id}`, source_node_id: "fetch", target_node_id: id })) : [],
  });
  act(() => useStepSamples.getState().setSample(sampleScopeOf(useWorkflow.getState()), "fetch", { total: 180 }));
  render(<IrNodeInspector nodeId={step} onClose={() => {}} />);
  if (step === "send") await screen.findByRole("textbox", { name: "Message" });
}

const rows = () => screen.getAllByRole("menuitem").map((row) => row.textContent);

beforeEach(() => {
  useStepVariables.setState({ variables: null });
});

describe("the variables in the list of a field", () => {
  it("stand after the earlier steps, each with its value in Default", async () => {
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Insert data from an earlier step or a variable" }));
    expect(rows()).toEqual(["Entire output", ".total180", "channel#test-orders", "max_orders5", "regionnot set", "signature(empty)"]);
    expect(screen.getByRole("menu")).toHaveTextContent("value in Default");
  });

  it("go into the field by their name, with the caret behind it", async () => {
    await open();
    typed("To ");
    const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Message" });
    field.setSelectionRange(3, 3);
    await userEvent.click(screen.getByRole("button", { name: /a variable$/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: /^channel/ }));
    expect(field).toHaveValue("To {{$vars.channel}}");
    expect(field.selectionStart).toBe("To {{$vars.channel}}".length);
  });

  it("are found by the search of a long list, and more than it shows are counted", async () => {
    await open({ variables: Array.from({ length: 70 }, (_, i) => variable(`v${i}`, `x${i}`)) });
    await userEvent.click(screen.getByRole("button", { name: /a variable$/ }));
    expect(screen.getByRole("menu")).toHaveTextContent("60 of 70 shown, type to narrow.");
    fireEvent.change(screen.getByRole("textbox", { name: "Search fields" }), { target: { value: "v69" } });
    expect(rows()).toEqual(["v69x69"]);
  });

  it("are offered to a step without an earlier one, also behind the switch of a field with a control of its own", async () => {
    await open({ earlier: false, parameters: { limit: { type: "NUMBER", label: "Limit", required: true } } });
    expect(screen.getByRole("button", { name: "Insert a variable" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /expression/i })).toBeInTheDocument();
    expect(screen.getByText(/button on a field to insert a variable\.$/)).toBeInTheDocument();
  });

  it.each([
    ["there are none", []],
    ["nobody knows them", null],
  ])("change nothing where %s", async (_, variables) => {
    await open({ variables });
    await userEvent.click(screen.getByRole("button", { name: "Insert data from an earlier step" }));
    expect(rows()).toEqual(["Entire output", ".total180"]);
    expect(screen.getByRole("menu")).not.toHaveTextContent("Variables");
  });

  it("aren't offered for a loop's Items, which no variable can be", async () => {
    await open({ step: "each" });
    const items = await screen.findByRole("textbox", { name: "Items" });
    await userEvent.click(within(items.parentElement!).getByRole("button", { name: "Insert data from an earlier step" }));
    expect(screen.getByRole("menu")).not.toHaveTextContent("Variables");
  });
});

describe("the line under a field that uses a variable", () => {
  it.each([
    ["its value in Default", "{{$vars.channel}}", "→ #test-orders · with Default's value"],
    ["a number inside a text", "At most {{ $vars.max_orders }} of {{fetch.total}}", "→ At most 5 of 180 · with Default's value"],
    ["an empty value", "{{$vars.signature}}", "→ (empty) · with Default's value"],
    ["one behind a ??", "{{fetch.gone ?? $vars.channel}}", "→ #test-orders · with Default's value"],
    ["only the step's value where it has one", "{{fetch.total ?? $vars.channel}}", "→ 180"],
  ])("shows %s", async (_, text, shown) => {
    await open();
    typed(text);
    expect((await screen.findByTestId("ref-preview")).textContent).toBe(shown);
  });

  it.each([
    ["there is no such variable", "{{$vars.chanel}}", 'There is no variable "chanel". Open Variables'],
    ["it has no value in Default", "For {{$vars.region}}", '"region" has no value in Default. Set it in Variables'],
    ["it stands behind a ?? the run never comes to", "{{fetch.total ?? $vars.region}}", '"region" has no value in Default. Set it in Variables'],
  ])("says so where %s, as a run is refused then", async (_, text, said) => {
    await open();
    typed(text);
    const note = await screen.findByTestId("no-variable-value");
    expect(note).toHaveTextContent(said);
    expect(within(note).getByRole("link")).toHaveAttribute("href", "/integrations?picker=0#variables");
    expect(within(note).getByRole("link")).toHaveAttribute("target", "_blank");
    expect(screen.queryByTestId("ref-preview")).toBeNull();
  });

  it("goes once the variable has a value", async () => {
    await open();
    typed("{{$vars.region}}");
    await screen.findByTestId("no-variable-value");
    act(() => useStepVariables.setState({ variables: [variable("region", "EU")] }));
    expect(screen.queryByTestId("no-variable-value")).toBeNull();
    expect(screen.getByTestId("ref-preview").textContent).toBe("→ EU · with Default's value");
  });

  it.each([
    ["nobody knows the variables", null, "{{$vars.channel}}"],
    ["it names none", VARIABLES, "{{$vars.channel.x}}"],
  ])("claims nothing where %s", async (_, variables, text) => {
    await open({ variables });
    typed(text);
    expect(screen.queryByTestId("ref-preview")).toBeNull();
    expect(screen.queryByTestId("no-variable-value")).toBeNull();
    expect(screen.queryByTestId("ref-preview-missing")).toBeNull();
  });
});

describe("what a Code step can read", () => {
  it("lists the variables, each copied without braces", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await open({ step: "count" });
    const list = await screen.findByTestId("code-upstream-refs");
    expect(list).toHaveTextContent("$varsVariables.channel.max_orders.region.signature");
    const channel = within(list).getByRole("button", { name: ".channel" });
    expect(channel).toHaveAttribute("title", "Copy $vars.channel — in Default: #test-orders");
    fireEvent.click(channel);
    expect(writeText).toHaveBeenCalledWith("$vars.channel");
    expect(await within(list).findByText("copied")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("counts those it has no room for", async () => {
    await open({ step: "count", variables: Array.from({ length: 23 }, (_, i) => variable(`v${i}`, "x")), earlier: false });
    expect(await screen.findByTestId("code-upstream-refs")).toHaveTextContent("And 3 more in Variables.");
  });
});

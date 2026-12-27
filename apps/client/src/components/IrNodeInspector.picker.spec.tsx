import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useStepSamples } from "@/store/useStepSamples";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");

const field = () => screen.getByRole("textbox", { name: "Message" });
const button = () => screen.getByRole("button", { name: "Insert data from an earlier step" });
const list = () => screen.queryByRole("menu");
const rows = () => screen.getAllByRole("menuitem");
const search = () => screen.queryByRole<HTMLInputElement>("textbox", { name: "Search fields" });

const openPicker = async () => {
  await userEvent.click(button());
  return screen.getByRole("menu");
};

beforeEach(async () => {
  const parameters: NodeTypeEntry["parameters"] = { text: { type: "SHORT_TEXT", label: "Message", required: true } };
  vi.mocked(catalogEntryFor).mockResolvedValue({ type: "slack.send", name: "Send", parameters } as NodeTypeEntry);
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
  useWorkflow.getState().resumeDraftIr({
    name: "Digest",
    nodes: [
      { id: "fetch", name: "Fetch", node_type: "orchestr:code", parameters: { code: "return 1;" } },
      { id: "send", name: "Send", node_type: "slack.send", parameters: { text: "" } },
    ],
    edges: [{ id: "e1", source_node_id: "fetch", target_node_id: "send" }],
  });
  act(() => useStepSamples.getState().setSample(sampleScopeOf(useWorkflow.getState()), "fetch", { first: 1, second: 2, last: 3 }));
  render(
    <main data-testid="page">
      <IrNodeInspector nodeId="send" onClose={() => {}} />
    </main>,
  );
  await screen.findByRole("textbox", { name: "Message" });
});

afterEach(() => vi.restoreAllMocks());

describe("what a field with a ?? will read", () => {
  const typed = (text: string) => act(() => useWorkflow.getState().updateIrNode("send", { parameters: { text } }));

  it.each([
    ["the first value", '{{fetch.first ?? "none"}}', "→ 1"],
    ["the fixed text", 'For {{fetch.gone ?? "nobody, yet"}}', "→ For nobody, yet"],
    ["the fixed number", "{{ fetch.gone ?? 0 }}", "→ 0"],
    ["the next step's value", "{{fetch.gone ?? fetch.last}}", "→ 3"],
    ["nothing where the ?? can't be read", "{{fetch.first ?? 'none'}}", "→ (empty)"],
  ])("shows %s", async (_, text, shown) => {
    typed(text);
    expect((await screen.findByTestId("ref-preview")).textContent).toBe(shown);
  });

  it("asks for a test of the step by its name, not of the whole reference", async () => {
    act(() => useStepSamples.getState().clearSample("fetch"));
    typed('{{fetch ?? "none"}}');
    expect((await screen.findByTestId("ref-preview-missing")).textContent).toBe('→ no sample yet — test "Fetch"');
  });
});

describe("the picker of an earlier step's fields", () => {
  it("stays open while it scrolls itself, or the text in its field does", async () => {
    fireEvent.scroll(await openPicker());
    fireEvent.scroll(field());

    expect(list()).toBeInTheDocument();
  });

  it.each([
    ["what holds its button scrolls", () => fireEvent.scroll(screen.getByTestId("page"))],
    ["the page scrolls", () => fireEvent.scroll(document)],
    ["the window is resized", () => fireEvent(window, new Event("resize"))],
  ])("closes when %s, with the focus on its button", async (_, move) => {
    await openPicker();
    move();

    expect(list()).toBeNull();
    expect(button()).toHaveFocus();
  });

  it("takes the focus to its first row, and Tab through every row to the last", async () => {
    await openPicker();
    const all = rows();
    expect(all).toHaveLength(4);
    for (const row of all) {
      expect(row).toHaveFocus();
      if (row !== all.at(-1)) await userEvent.tab();
    }
    await userEvent.keyboard("{Enter}");

    expect(field()).toHaveValue("{{fetch.last}}");
    expect(list()).toBeNull();
  });

  it("moves with the arrow keys, Home and End, and stops at either end", async () => {
    await openPicker();
    const all = rows();
    const after = async (key: string) => {
      await userEvent.keyboard(`{${key}}`);
      return all.indexOf(document.activeElement as HTMLElement);
    };

    expect([await after("ArrowDown"), await after("ArrowDown"), await after("ArrowUp")]).toEqual([1, 2, 1]);
    expect([await after("End"), await after("ArrowDown")]).toEqual([3, 3]);
    expect([await after("Home"), await after("ArrowUp")]).toEqual([0, 0]);
  });

  it("goes to the row whose name starts with what is typed, and starts over when it opens again", async () => {
    await openPicker();
    await userEvent.keyboard("s");
    expect(rows()[2]).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(field()).toHaveValue("{{fetch.second}}");

    await openPicker();
    await userEvent.keyboard("l");
    expect(rows()[3]).toHaveFocus();
  });

  it.each([
    ["Tab from its last row", 3, false],
    ["Shift+Tab from its first", 0, true],
  ])("%s closes it, back in the field", async (_, row, shift) => {
    await openPicker();
    act(() => rows()[row]!.focus());
    await userEvent.tab({ shift });

    expect(list()).toBeNull();
    expect(field()).toHaveFocus();
  });

  it("leaves what is typed into its box for a trigger's payload to that box", async () => {
    act(() =>
      useWorkflow.getState().resumeDraftIr({
        name: "Digest",
        nodes: [
          { id: "hook", name: "Hook", node_type: "orchestr:webhook", parameters: {} },
          { id: "send", name: "Send", node_type: "slack.send", parameters: { text: "" } },
        ],
        edges: [{ id: "e1", source_node_id: "hook", target_node_id: "send" }],
      }),
    );
    const menu = await openPicker();
    await userEvent.click(within(menu).getByRole("button", { name: /paste/i }));
    const box = within(menu).getByRole("textbox");
    await userEvent.type(box, "in{Home}{ArrowDown}{End}s");

    expect(box).toHaveFocus();
    expect(box).toHaveValue("ins");
  });

  it("has no search box while its rows are in sight", async () => {
    act(() => useStepSamples.getState().setSample(sampleScopeOf(useWorkflow.getState()), "fetch", Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, i]))));
    await openPicker();

    expect(rows()).toHaveLength(10);
    expect(search()).toBeNull();
  });

  it.each([
    ["below its button", 700, 100, { top: "132px", maxHeight: "300px" }],
    ["above a button low in the window", 700, 600, { bottom: "104px", maxHeight: "300px" }],
    ["below, only as high as there is room", 500, 200, { top: "232px", maxHeight: "260px" }],
    ["above, only as high as there is room", 500, 250, { bottom: "254px", maxHeight: "238px" }],
  ])("opens %s, inside the window", async (_, height, y, place) => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(height);
    vi.spyOn(button(), "getBoundingClientRect").mockReturnValue(new DOMRect(500, y, 32, 28));

    expect((await openPicker()).parentElement!.style).toMatchObject(place);
  });
});

describe("the search box of a list longer than its height", () => {
  const names = () => screen.queryAllByRole("menuitem").map((row) => row.dataset.label ?? row.textContent);

  beforeEach(() => {
    act(() => {
      useWorkflow.getState().resumeDraftIr({
        name: "Digest",
        nodes: [
          { id: "fetch", name: "Get email", node_type: "orchestr:code", parameters: { code: "return 1;" } },
          { id: "shape", name: "Shape", node_type: "orchestr:code", parameters: { code: "return 1;" } },
          { id: "send", name: "Send", node_type: "slack.send", parameters: { text: "" } },
        ],
        edges: [
          { id: "e1", source_node_id: "fetch", target_node_id: "shape" },
          { id: "e2", source_node_id: "shape", target_node_id: "send" },
        ],
      });
      const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, i]));
      useStepSamples.getState().setSample(sampleScopeOf(useWorkflow.getState()), "fetch", { ...many, user: { Email: "a@example.com" } });
      useStepSamples.getState().setSample(sampleScopeOf(useWorkflow.getState()), "shape", { "first name": "Ana", userId: 5 });
    });
  });

  it("narrows it by any part of a field's name, or of a step's for its whole output", async () => {
    await openPicker();
    const all = names();
    await userEvent.type(search()!, "email");
    expect(names()).toEqual(["Entire output", "user.Email"]);
    expect(screen.queryByText("Shape")).toBeNull();

    await userEvent.clear(search()!);
    expect(names()).toEqual(all);
    await userEvent.type(search()!, ".USER ");
    expect(names()).toEqual(["user", "user.Email", "userId"]);
    await userEvent.clear(search()!);
    await userEvent.type(search()!, "first n");
    expect(names()).toEqual(["first name"]);
  });

  const sampled = (step: string, output: unknown) => act(() => useStepSamples.getState().setSample(sampleScopeOf(useWorkflow.getState()), step, output));
  const numbered = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, i]));

  it("finds a field past the rows shown, at any depth, and says how many there are", async () => {
    sampled("fetch", { user: numbered(1300), a: { b: { c: { d: { e: { f: { deepest: 1 } } } } } }, customer_email: "a@example.com" });
    await openPicker();
    expect(names().slice(0, 3)).toEqual(["Entire output", "user", "user.f0"]);
    expect(names()).toHaveLength(1 + 60 + 3);
    expect(screen.getByText("60 of 1,309 shown, type to narrow.")).toBeInTheDocument();

    await userEvent.type(search()!, "customer_email");
    expect(names()).toEqual(["customer_email"]);
    expect(screen.queryByText(/shown, type to narrow/)).toBeNull();
    await userEvent.clear(search()!);
    await userEvent.type(search()!, "deepest");
    await userEvent.keyboard("{Enter}{Enter}");
    expect(field()).toHaveValue("{{fetch.a.b.c.d.e.f.deepest}}");
  });

  it("shows sixty fields without a word about more", async () => {
    sampled("fetch", numbered(60));
    await openPicker();
    expect(names()).toHaveLength(1 + 60 + 3);
    expect(screen.queryByText(/shown, type to narrow/)).toBeNull();
  });

  it.each([
    ["nothing it couldn't look through", {}, "No matching fields."],
    ["a list", { rows: [{ nope: 1 }] }, "No matching fields. Not searched: what's inside a list."],
    ["an empty list", { rows: [] }, "No matching fields."],
    ["a step not tested yet", undefined, "No matching fields. Not searched: steps not tested yet."],
  ])("says where it couldn't look when nothing matches: %s", async (_, output, says) => {
    act(() => useStepSamples.getState().clearSample("shape"));
    if (output) sampled("shape", output);
    await openPicker();
    await userEvent.type(search()!, "nope");
    expect(screen.getByRole("status")).toHaveTextContent(new RegExp(`^${says}$`));
  });

  it("asks to test only a step that wasn't", async () => {
    sampled("shape", [1, 2]);
    await openPicker();
    expect(screen.queryByText(/Open this step and Test it/)).toBeNull();
    await userEvent.keyboard("{Escape}");
    act(() => useStepSamples.getState().clearSample("shape"));
    await openPicker();
    expect(screen.getByText(/Open this step and Test it/)).toBeInTheDocument();
  });

  it("asks for a run, not a test, where a step has no test of its own", async () => {
    act(() => {
      useStepSamples.getState().clearSample("shape");
      useWorkflow.getState().updateIrNode("shape", { node_type: "orchestr:call_workflow" });
    });
    await openPicker();
    expect(screen.getByText("Run the workflow once to list its fields.")).toBeInTheDocument();
    expect(screen.queryByText(/Open this step and Test it/)).toBeNull();
  });

  it("says when nothing matches, and starts empty the next time", async () => {
    await openPicker();
    await userEvent.type(search()!, "nope");
    expect(screen.getByRole("status")).toHaveTextContent("No matching fields.");
    expect(list()).toBeNull();
    await userEvent.keyboard("{Enter}{ArrowDown}");
    expect(search()).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(search()).toBeNull();
    expect(field()).toHaveFocus();

    await openPicker();
    expect(search()).toHaveValue("");
  });

  it("takes what is typed on a row, a space aside, and gives the focus back with the arrows", async () => {
    await openPicker();
    expect(rows()[0]).toHaveFocus();
    await userEvent.keyboard("userI");
    expect(search()).toHaveFocus();
    expect(search()).toHaveValue("userI");
    await userEvent.keyboard("{ArrowDown}");
    expect(rows()[0]).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    expect(search()).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(rows()[0]).toHaveFocus();
    await userEvent.keyboard(" ");

    expect(field()).toHaveValue("{{shape.userId}}");
  });

  it.each([{ isComposing: true }, { shiftKey: true }, { metaKey: true }])("keeps a key that isn't a plain Enter: %j", async (more) => {
    await openPicker();
    act(() => search()!.focus());
    fireEvent.keyDown(search()!, { key: "Enter", ...more });
    expect(search()).toHaveFocus();
  });

  it("is before the first row for Tab, and Shift+Tab from it closes the list", async () => {
    await openPicker();
    await userEvent.tab({ shift: true });
    expect(search()).toHaveFocus();
    await userEvent.tab({ shift: true });

    expect(list()).toBeNull();
    expect(field()).toHaveFocus();
  });

  it("stays where it is while the rows under it get fewer", async () => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(700);
    vi.spyOn(button(), "getBoundingClientRect").mockReturnValue(new DOMRect(500, 600, 32, 28));
    const { style } = (await openPicker()).parentElement!;
    expect(style).toMatchObject({ bottom: "104px", height: "300px" });
    await userEvent.type(search()!, "userId");
    expect(style).toMatchObject({ bottom: "104px", height: "300px" });
  });
});

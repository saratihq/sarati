import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useStepSamples } from "@/store/useStepSamples";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");

const field = () => screen.getByRole("textbox", { name: "text" });
const button = () => screen.getByRole("button", { name: "Insert data from an earlier step" });
const list = () => screen.queryByRole("menu");
const rows = () => screen.getAllByRole("menuitem");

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
  act(() => useStepSamples.getState().setSample("Digest", "fetch", { first: 1, second: 2, last: 3 }));
  render(
    <main data-testid="page">
      <IrNodeInspector nodeId="send" onClose={() => {}} />
    </main>,
  );
  await screen.findByRole("textbox", { name: "text" });
});

afterEach(() => vi.restoreAllMocks());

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

  it.each([
    ["below its button", 700, 100, { top: "132px", maxHeight: "300px" }],
    ["above a button low in the window", 700, 600, { bottom: "104px", maxHeight: "300px" }],
    ["below, only as high as there is room", 500, 200, { top: "232px", maxHeight: "260px" }],
    ["above, only as high as there is room", 500, 250, { bottom: "254px", maxHeight: "238px" }],
  ])("opens %s, inside the window", async (_, height, y, place) => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(height);
    vi.spyOn(button(), "getBoundingClientRect").mockReturnValue(new DOMRect(500, y, 32, 28));

    expect((await openPicker()).style).toMatchObject(place);
  });
});

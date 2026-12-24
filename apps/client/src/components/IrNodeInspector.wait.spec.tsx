import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useStepSamples } from "@/store/useStepSamples";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");

const WAIT = {
  type: "orchestr:wait_for_duration",
  name: "Wait",
  description: "Pauses the run.",
  parameters: {
    amount: { type: "number", description: "How long to wait, e.g. 3", required: true },
    unit: {
      type: "string",
      description: "One of: minutes, hours, days",
      required: true,
      options: ["minutes", "hours", "days"].map((value) => ({ label: value, value })),
    },
  },
} as unknown as NodeTypeEntry;

const open = async (parameters: Record<string, unknown>, entry = WAIT) => {
  vi.mocked(catalogEntryFor).mockResolvedValue(entry);
  useWorkflow.getState().resumeDraftIr({
    name: "Reminder",
    nodes: [
      { id: "fetch", name: "Fetch", node_type: "slack.send", parameters: {} },
      { id: "wait", name: "Wait", node_type: entry.type, parameters },
    ],
    edges: [{ id: "e1", source_node_id: "fetch", target_node_id: "wait" }],
  });
  render(<IrNodeInspector nodeId="wait" onClose={() => {}} />);
  await screen.findByText("Pauses the run.");
};
const saved = () =>
  (useWorkflow.getState().workflowJson as { nodes: Array<{ parameters: Record<string, unknown> }> }).nodes[1]!.parameters;
const unit = () => screen.getByRole("combobox", { name: "unit" });

beforeEach(() => {
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
});

describe("a wait's unit", () => {
  it("is chosen from the three there are", async () => {
    await open({ amount: 3 });
    expect(within(unit()).getAllByRole("option").map((o) => o.textContent)).toEqual(["Select…", "minutes", "hours", "days"]);
    fireEvent.change(unit(), { target: { value: "days" } });
    expect(saved()).toEqual({ amount: 3, unit: "days" });
  });

  it.each(["day", "Days", "fortnight"])("shows a saved %s as it is, and leaves it until another is chosen", async (value) => {
    await open({ amount: 3, unit: value });
    expect(unit()).toHaveDisplayValue(value);
    expect(saved()).toEqual({ amount: 3, unit: value });
  });

  it("shows a saved reference as text", async () => {
    await open({ amount: 3, unit: "{{fetch.unit}}" });
    expect(screen.getByRole("textbox", { name: "unit" })).toHaveValue("{{fetch.unit}}");
    expect(saved()).toEqual({ amount: 3, unit: "{{fetch.unit}}" });
  });
});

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
    amount: { type: "number", description: "How long to wait, e.g. 3", required: true, literal: true },
    unit: {
      type: "string",
      description: "One of: minutes, hours, days",
      required: true,
      options: ["minutes", "hours", "days"].map((value) => ({ label: value, value })),
      literal: true,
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
const unit = () => screen.getByRole("combobox", { name: "Unit" });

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
    expect(screen.getByRole("textbox", { name: "Unit" })).toHaveValue("{{fetch.unit}}");
    expect(saved()).toEqual({ amount: 3, unit: "{{fetch.unit}}" });
  });
});

const EVENT = {
  type: "orchestr:wait_for_event",
  name: "Wait for event",
  description: "Pauses the run.",
  parameters: {
    topic: { type: "string", description: "Event name the run waits for", required: true, literal: true },
    timeout_ms: { type: "number", description: "How long to wait, in milliseconds", required: true, literal: true },
  },
} as unknown as NodeTypeEntry;

describe("fields that data from an earlier step can't fill", () => {
  const OFFER = /Insert data from an earlier step|Use an expression/;
  const REFUSES = "Data from an earlier step can't be used here.";

  it.each([
    ["a wait", WAIT, { amount: 3, unit: "days" }],
    ["a wait for an event", EVENT, { topic: "approval", timeout_ms: 1000 }],
  ])("%s offers none, and doesn't explain how to insert it", async (_, entry, parameters) => {
    await open(parameters, entry);
    expect(screen.queryByRole("button", { name: OFFER })).not.toBeInTheDocument();
    expect(screen.queryByText(/button on a field to insert an/)).not.toBeInTheDocument();
    expect(screen.queryByText(REFUSES)).not.toBeInTheDocument();
  });

  it("says so under a reference that is there already, and leads back to a number", async () => {
    await open({ amount: "{{fetch.days}}", unit: "days" });
    expect(screen.getByRole("textbox", { name: "Amount" })).toHaveValue("{{fetch.days}}");
    expect(screen.getByText(REFUSES)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use a fixed value for Amount" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "Amount" }), { target: { value: "2" } });
    expect(saved()).toEqual({ amount: 2, unit: "days" });
  });

  it("offers it on every other step's fields", async () => {
    await open({ text: "Hi" }, { type: "slack.post", name: "Post", description: "Pauses the run.", parameters: { text: { type: "string" } } } as unknown as NodeTypeEntry);
    expect(screen.getByRole("button", { name: OFFER })).toBeInTheDocument();
    expect(screen.getByText(/button on a field to insert an/)).toBeInTheDocument();
  });
});

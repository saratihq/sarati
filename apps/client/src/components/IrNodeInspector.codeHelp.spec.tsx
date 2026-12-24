import { render, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useStepSamples } from "@/store/useStepSamples";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/components/CodeMirrorEditor", () => ({ default: () => null }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");
const FOR_AGENTS = "Run a code snippet in a secure sandbox to transform the run data.";
const FIELD_HINT = /button on a field to insert an/;

const open = async (node_type: string, before = "slack.send") => {
  vi.mocked(catalogEntryFor).mockResolvedValue({ type: node_type, name: "Step", description: FOR_AGENTS, parameters: {} } as unknown as NodeTypeEntry);
  useWorkflow.getState().resumeDraftIr({
    name: "Digest",
    nodes: [
      { id: "fetch", name: "Fetch", node_type: before, parameters: {} },
      { id: "convert", name: "Convert", node_type, parameters: node_type === "orchestr:code" ? { code: "return 1;" } : {} },
    ],
    edges: [{ id: "e1", source_node_id: "fetch", target_node_id: "convert" }],
  });
  render(<IrNodeInspector nodeId="convert" onClose={() => {}} />);
};

beforeEach(() => {
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
});

it("tells a person what a Code step does, reads and hands on, and where to read more", async () => {
  await open("orchestr:code");

  expect(await screen.findByText("Runs your code on what the steps before it gave, and hands on what you return.")).toBeInTheDocument();
  expect(screen.getByText("What your code can read")).toBeInTheDocument();
  const help = screen.getByRole("link", { name: "More about code" });
  expect(help).toHaveAttribute("href", "https://docs.sarati.io/build/steps/#writing-code");
  expect(help.parentElement).toHaveTextContent("Later steps read what you return as {{convert.…}}. await works. No network, no files, 5 seconds at most. More about code");
  expect(screen.queryByText(FOR_AGENTS)).not.toBeInTheDocument();
  expect(screen.queryByText(FIELD_HINT)).not.toBeInTheDocument();
});

it.each([
  ["orchestr:trigger", "Started by hand, it brings no data."],
  ["orchestr:webhook", "Open that step and load a sample event to list its fields."],
  ["orchestr:schedule", "Open that step and load a sample event to list its fields."],
  ["orchestr:chat", "Its fields show here after a run that brings some."],
  ["slack.send", "Test that step to list its fields."],
  ["orchestr:call_workflow", "Run the workflow once to list its fields."],
])("says what lists the fields of %s, which has given nothing yet", async (node_type, says) => {
  await open("orchestr:code", node_type);
  expect(within(await screen.findByTestId("code-upstream-refs")).getByText(says)).toBeInTheDocument();
});

it("doesn't ask for a test of a step that gave plain text", async () => {
  useStepSamples.getState().setSample("Digest", "fetch", "sent");
  await open("orchestr:code");
  expect(within(await screen.findByTestId("code-upstream-refs")).getByText("What it gave has no fields.")).toBeInTheDocument();
});

it("leaves another step its catalog description and the hint about its fields", async () => {
  await open("slack.update");

  expect(await screen.findByText(FOR_AGENTS)).toBeInTheDocument();
  expect(screen.getByText(FIELD_HINT)).toBeInTheDocument();
});

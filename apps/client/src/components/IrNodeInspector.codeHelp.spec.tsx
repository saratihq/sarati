import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/components/CodeMirrorEditor", () => ({ default: () => null }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");
const FOR_AGENTS = "Run a code snippet in a secure sandbox to transform the run data.";
const FIELD_HINT = /button on a field to insert an/;

const open = async (node_type: string) => {
  vi.mocked(catalogEntryFor).mockResolvedValue({ type: node_type, name: "Step", description: FOR_AGENTS, parameters: {} } as unknown as NodeTypeEntry);
  useWorkflow.getState().resumeDraftIr({
    name: "Digest",
    nodes: [
      { id: "fetch", name: "Fetch", node_type: "slack.send", parameters: {} },
      { id: "convert", name: "Convert", node_type, parameters: node_type === "orchestr:code" ? { code: "return 1;" } : {} },
    ],
    edges: [{ id: "e1", source_node_id: "fetch", target_node_id: "convert" }],
  });
  render(<IrNodeInspector nodeId="convert" onClose={() => {}} />);
};

beforeEach(() => useWorkflow.getState().reset());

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

it("leaves another step its catalog description and the hint about its fields", async () => {
  await open("slack.update");

  expect(await screen.findByText(FOR_AGENTS)).toBeInTheDocument();
  expect(screen.getByText(FIELD_HINT)).toBeInTheDocument();
});

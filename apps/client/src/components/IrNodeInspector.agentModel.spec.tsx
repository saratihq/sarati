import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");
const catalogEntry = vi.mocked(catalogEntryFor);

const option = (group: string, provider: string, model: string, label = model) => ({
  label,
  group,
  value: { provider, model },
});

/** The AI Agent row as `/api/node-types` serves it, with fewer models. */
const AGENT_ROW = {
  type: "orchestr:agent",
  name: "AI Agent",
  parameters: {
    model: {
      type: "object",
      required: false,
      options: [
        option("Claude", "claude", "claude-opus-4-8"),
        option("OpenAI", "openai", "gpt-6-luna"),
        option("OpenAI", "openai", "gpt-4o", "gpt-4o (gpt-6-luna from January 14, 2027)"),
        option("Gemini", "gemini", "gemini-3.6-flash"),
      ],
    },
  },
} as unknown as NodeTypeEntry;

function open(node_type: string, parameters: Record<string, unknown>): void {
  const node = { id: "ai", name: "ai", node_type, type_version: 1, parameters, position: { x: 0, y: 0 }, metadata: {} };
  const doc = { version: "1", name: "models", nodes: [node], edges: [] };
  useWorkflow.setState({ workflowId: null, workflowJson: doc, workflowIr: structuredClone(doc) });
  render(<IrNodeInspector nodeId="ai" onClose={() => {}} />);
}

const stored = (): Record<string, unknown> =>
  (useWorkflow.getState().workflowJson as { nodes: Array<{ parameters: Record<string, unknown> }> }).nodes[0]!.parameters;

async function agentModels(): Promise<HTMLSelectElement> {
  const select = screen.getByTestId("agent-model-select") as HTMLSelectElement;
  await waitFor(() => expect(select.disabled).toBe(false));
  return select;
}

const shown = (select: HTMLSelectElement): string => select.selectedOptions[0]?.textContent ?? "";
beforeEach(() => {
  catalogEntry.mockResolvedValue(AGENT_ROW);
});

describe("IrNodeInspector AI Agent model", () => {
  it("offers the catalog's models under their vendors, by the catalog's labels", async () => {
    open("orchestr:agent", {});
    const select = await agentModels();
    const groups = [...select.querySelectorAll("optgroup")].map((group) => [
      group.label,
      within(group).getAllByRole("option").map((o) => o.textContent),
    ]);

    expect(groups).toEqual([
      ["Claude", ["claude-opus-4-8"]],
      ["OpenAI", ["gpt-6-luna", "gpt-4o (gpt-6-luna from January 14, 2027)"]],
      ["Gemini", ["gemini-3.6-flash"]],
    ]);
    expect(shown(select)).toBe("claude-opus-4-8");
    expect(stored()).toEqual({});
  });

  it("keeps the saved model until another is picked, and stores that one with its vendor", async () => {
    open("orchestr:agent", { model: { provider: "openai", model: "gpt-4o" } });
    const select = await agentModels();

    expect(shown(select)).toBe("gpt-4o (gpt-6-luna from January 14, 2027)");
    expect(stored().model).toEqual({ provider: "openai", model: "gpt-4o" });

    await userEvent.selectOptions(select, "gemini-3.6-flash");
    expect(stored().model).toEqual({ provider: "gemini", model: "gemini-3.6-flash" });
  });

  it("keeps a saved model that isn't on the list", async () => {
    open("orchestr:agent", { model: { provider: "gemini", model: "gemini-2.5-pro" } });
    const select = await agentModels();

    expect(shown(select)).toBe("gemini-2.5-pro");
    expect(stored().model).toEqual({ provider: "gemini", model: "gemini-2.5-pro" });
  });

  it("says when the models could not be loaded, with the saved one still shown", async () => {
    catalogEntry.mockResolvedValue(null);
    open("orchestr:agent", { model: { provider: "openai", model: "gpt-6-luna" } });

    expect(await screen.findByText(/Couldn't load the models/)).toBeTruthy();
    const select = screen.getByTestId("agent-model-select") as HTMLSelectElement;
    expect(shown(select)).toBe("gpt-6-luna");
    expect(select.disabled).toBe(true);
  });
});

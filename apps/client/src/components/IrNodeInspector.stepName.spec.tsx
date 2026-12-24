import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as api from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn().mockResolvedValue(null) }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn().mockResolvedValue({ connections: [] }),
  runAsAccounts: vi.fn().mockResolvedValue({ steps: [] }),
  listTriggerCatalog: vi.fn().mockResolvedValue({ triggers: [] }),
}));

const title = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Step title" });
const held = () => (useWorkflow.getState().workflowJson as { nodes: Array<{ name: string }> }).nodes[0]!.name;
function open(name: string): void {
  const doc = { version: "1", name: "Digest", nodes: [{ id: "wait", name, node_type: "orchestr:wait_for_event", parameters: { topic: "ok" }, position: { x: 0, y: 0 }, metadata: {} }], edges: [] };
  useWorkflow.setState({ workflowId: "wf-1", workflowJson: doc, workflowIr: doc, lastGeneratedJson: doc, dirty: false });
  render(<IrNodeInspector nodeId="wait" onClose={() => {}} />);
}

beforeEach(() => useWorkflow.getState().reset());

describe("the title of a step", () => {
  it.each([["typed", (text: string) => userEvent.type(title(), text)], ["pasted", (text: string) => userEvent.click(title()).then(() => userEvent.paste(text))]])(
    "stops at 200 characters, %s",
    async (_, enter) => {
      open("n".repeat(195));
      await enter("12345678");
      expect(held()).toBe(`${"n".repeat(195)}12345`);
      expect(title()).toBeValid();
    },
  );

  it("leaves a longer one stored before as it is, and says what is wrong until it is short enough", async () => {
    const long = "n".repeat(202);
    open(long);
    expect(title()).toHaveValue(long);
    expect(held()).toBe(long);
    expect(useWorkflow.getState().dirty).toBe(false);
    expect(title()).toBeInvalid();
    expect(title()).toHaveAccessibleDescription("A step's name can have at most 200 characters. This one has 202.");

    await userEvent.type(title(), "{Backspace}x");
    expect(held()).toBe(long.slice(1));
    expect(title()).toHaveAccessibleDescription("A step's name can have at most 200 characters. This one has 201.");
    await userEvent.type(title(), "{Backspace}");
    expect(title()).toBeValid();
    expect(title()).not.toHaveAccessibleDescription();
  });
});

import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import type { Connection, NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  runAsAccounts: vi.fn(),
  connectionAccount: vi.fn(),
  loadNodeTypeOptions: vi.fn(),
  listTriggerCatalog: vi.fn(),
  listWorkflowsCallableBySteps: vi.fn(),
}));

const { catalogEntryFor } = await import("./NodeCatalogPanel");
const DOWN = "Can't reach the Sarati server.";

const mine: Connection = {
  id: "conn-mine",
  provider: "gmail",
  display_name: null,
  auth_type: "managed",
  status: "active",
  account: { subject: "user", email: "you@e2e.local", id: "you@e2e.local", name: null, handle: null },
};

function open(node: Record<string, unknown>): void {
  const doc = {
    version: "1",
    name: "retries",
    nodes: [{ type_version: 1, parameters: {}, position: { x: 0, y: 0 }, metadata: {}, ...node }],
    edges: [],
  };
  useWorkflow.setState({ workflowId: "wf-1", workflowJson: doc, workflowIr: structuredClone(doc), lastGeneratedJson: structuredClone(doc), dirty: false });
  render(<IrNodeInspector nodeId={node.id as string} onClose={() => {}} />);
}

// Retry by keyboard from a first failure: it holds, reading Retrying…, through an identical failure announced afresh, then runs once more.
async function retryThrough(scope: () => HTMLElement, failAgain: () => void, calls: () => number) {
  const user = userEvent.setup();
  const retry = await within(scope()).findByRole("button", { name: "Retry" });
  act(() => retry.focus());
  const added = alertsAdded();

  await user.keyboard("{Enter}");
  expect(within(scope()).getByRole("button", { name: "Retrying…" })).toHaveFocus();
  const asked = calls();
  await user.keyboard("{Enter}");
  expect(calls()).toBe(asked);
  await act(async () => failAgain());
  expect(added).toEqual([DOWN]);
  expect(within(scope()).getByRole("button", { name: "Retry" })).toHaveFocus();

  await user.keyboard("{Enter}");
  return user;
}

async function handedTo(user: ReturnType<typeof userEvent.setup>, control: HTMLElement) {
  expect(document.activeElement).toContainElement(control);
  expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  await user.tab();
  expect(control).toHaveFocus();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(catalogEntryFor).mockResolvedValue(null);
  vi.mocked(api.connectionAccount).mockResolvedValue({ account: mine.account ?? null } as Awaited<ReturnType<typeof api.connectionAccount>>);
});

describe("IrNodeInspector: a list that failed to load, retried", () => {
  it("the trigger catalog hands focus to the triggers once they load", async () => {
    const again = Promise.withResolvers<{ triggers: api.TriggerCatalogEntry[] }>();
    const last = Promise.withResolvers<{ triggers: api.TriggerCatalogEntry[] }>();
    const listTriggerCatalog = vi.mocked(api.listTriggerCatalog);
    listTriggerCatalog.mockRejectedValueOnce(new Error(DOWN)).mockReturnValueOnce(again.promise).mockReturnValueOnce(last.promise);
    open({ id: "trigger", name: "Trigger", node_type: "orchestr:trigger" });
    await userEvent.click(await screen.findByRole("button", { name: "Change" }));
    const picker = () => screen.getByTestId("trigger-type-config");

    const user = await retryThrough(picker, () => again.reject(new Error(DOWN)), () => listTriggerCatalog.mock.calls.length);
    await act(async () =>
      last.resolve({
        triggers: [{ name: "Webhook", type: "orchestr:webhook", category: "control", description: "On an HTTP call", parameters: {}, auth: "none" }],
      }),
    );
    await handedTo(user, within(picker()).getByRole("button", { name: /Manual/ }));
  });

  it("the step's accounts hand focus to the account picker once they load", async () => {
    const again = Promise.withResolvers<{ connections: Connection[] }>();
    const last = Promise.withResolvers<{ connections: Connection[] }>();
    const listConnections = vi.mocked(api.listConnections);
    listConnections.mockRejectedValueOnce(new Error(DOWN)).mockReturnValueOnce(again.promise).mockReturnValueOnce(last.promise);
    vi.mocked(api.runAsAccounts).mockResolvedValue({
      steps: [
        {
          node_id: "send_report",
          node_name: "Email me the report",
          app: "gmail",
          state: "only",
          connection_id: mine.id,
          accounts: [mine.id],
          managed_only: false,
          message: null,
        },
      ],
    });
    vi.mocked(catalogEntryFor).mockResolvedValue({
      type: "gmail.send_email",
      name: "Send email",
      category: "gmail",
      description: "Send an email.",
      auth: "connection",
      parameters: {},
    } as NodeTypeEntry);
    open({ id: "send_report", name: "Email me the report", node_type: "gmail.send_email" });
    const field = () => screen.getByTestId("connection-field");
    await screen.findByTestId("connection-field");

    const user = await retryThrough(field, () => again.reject(new Error(DOWN)), () => listConnections.mock.calls.length);
    await act(async () => last.resolve({ connections: [mine] }));
    await handedTo(user, within(field()).getByTestId("connection-select"));
  });

  it("the callable workflows hand focus to the picker once they load", async () => {
    const again = Promise.withResolvers<{ workflows: api.StepCallableWorkflow[] }>();
    const last = Promise.withResolvers<{ workflows: api.StepCallableWorkflow[] }>();
    const listWorkflowsCallableBySteps = vi.mocked(api.listWorkflowsCallableBySteps);
    listWorkflowsCallableBySteps.mockRejectedValueOnce(new Error(DOWN)).mockReturnValueOnce(again.promise).mockReturnValueOnce(last.promise);
    open({ id: "call", name: "Call another", node_type: "orchestr:call_workflow" });
    const editor = () => screen.getByTestId("call-workflow-editor");
    await screen.findByTestId("call-workflow-editor");

    const user = await retryThrough(editor, () => again.reject(new Error(DOWN)), () => listWorkflowsCallableBySteps.mock.calls.length);
    await act(async () => last.resolve({ workflows: [{ workflow_id: "wf-2", name: "Enrich lead", description: "", inputs: [], environments: [] }] }));
    await handedTo(user, within(editor()).getByTestId("call-workflow-picker"));
  });
});

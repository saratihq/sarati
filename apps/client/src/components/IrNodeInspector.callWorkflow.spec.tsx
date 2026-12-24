import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  listTriggerCatalog: vi.fn(),
  listWorkflowsCallableBySteps: vi.fn(),
  getWorkflow: vi.fn(),
}));

const { catalogEntryFor } = await import("./NodeCatalogPanel");

const inEach = (...unavailable: Array<api.UncallableReason | null>): api.StepCallableEnvironment[] =>
  ["production", "staging", "uat"].map((environment, i) => ({ environment, unavailable: unavailable[i] }));

const callable = (workflow_id: string, name: string, environments: api.StepCallableEnvironment[]): api.StepCallableWorkflow => ({
  workflow_id,
  name,
  description: "",
  inputs: [],
  environments,
});

async function openCalling(workflowId: string): Promise<HTMLSelectElement> {
  const doc = {
    version: "1",
    name: "caller",
    nodes: [{ id: "call", name: "Call", node_type: "orchestr:call_workflow", type_version: 1, parameters: { workflow_id: workflowId }, position: { x: 0, y: 0 }, metadata: {} }],
    edges: [],
  };
  useWorkflow.setState({ workflowId: "wf-1", workflowJson: doc, workflowIr: structuredClone(doc), lastGeneratedJson: structuredClone(doc), dirty: false });
  render(<IrNodeInspector nodeId="call" onClose={() => {}} />);
  const picker = await screen.findByTestId<HTMLSelectElement>("call-workflow-picker");
  await waitFor(() => expect(picker).toBeEnabled());
  return picker;
}

describe("IrNodeInspector: where a step can call a workflow", () => {
  beforeEach(() => {
    vi.mocked(catalogEntryFor).mockResolvedValue(null);
    vi.mocked(api.listConnections).mockResolvedValue({ connections: [] });
    vi.mocked(api.listWorkflowsCallableBySteps).mockResolvedValue({
      workflows: [
        callable("ok", "enrich_lead", inEach(null, null, null)),
        callable("draft", "score_lead", inEach(null, "not_live", "not_live")),
        callable("mixed", "sync_crm", inEach(null, "waits_for_event", "not_live")),
        callable("waits", "ask_person", inEach("waits_for_event", "not_live", "not_live")),
        callable("broken", "old_sync", inEach("cannot_run", "cannot_run", "not_callable")),
      ],
    });
  });

  it("lists one no environment can call with its reason and unpickable, and one that fails in some as pickable, saying where", async () => {
    await openCalling("");
    expect(await screen.findByRole("option", { name: "enrich_lead" })).toBeEnabled();
    expect(screen.getByRole("option", { name: "score_lead" })).toBeEnabled();
    expect(screen.getByRole("option", { name: "sync_crm — fails in staging: it waits for an event" })).toBeEnabled();
    expect(screen.getByRole("option", { name: "ask_person — can't be called: it waits for an event" })).toBeDisabled();
    expect(screen.getByRole("option", { name: "old_sync — can't be called: its live version can't run" })).toBeDisabled();
    expect(screen.queryByText(/This step will fail|Not live/)).not.toBeInTheDocument();
  });

  it("says under the chosen one where the step fails and why, and where it isn't live yet", async () => {
    await openCalling("mixed");
    expect(await screen.findByText(/^This step will fail in staging: that workflow's live version there has a Wait for event step/)).toBeInTheDocument();
    expect(screen.getByText("Not live in uat yet, so a run there fails at this step.")).toBeInTheDocument();
  });

  it("names one that isn't callable, says what it needs and leads to it", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValue({ name: "Send receipt" } as api.WorkflowDetailResponse);
    const picker = await openCalling("lost");
    expect(await screen.findByRole("option", { name: "Send receipt" })).toBeInTheDocument();
    expect(picker).toHaveValue("lost");
    expect(screen.getByText(/^This workflow can't be called yet: its live version needs/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open it" })).toHaveAttribute("href", "/workflows/lost/edit");
  });

  it("says when the one it calls is gone, and leaves it chosen", async () => {
    vi.mocked(api.getWorkflow).mockRejectedValue(new api.ApiError("Workflow lost not found", 404));
    const picker = await openCalling("lost");
    expect(await screen.findByText("This workflow was deleted, or you don't have access to it. Select another one.")).toBeInTheDocument();
    expect(picker).toHaveValue("lost");
    expect(screen.queryByRole("link", { name: "Open it" })).not.toBeInTheDocument();
  });

  it("says how to make one callable only while none is chosen", async () => {
    vi.mocked(api.listWorkflowsCallableBySteps).mockResolvedValue({ workflows: [] });
    await openCalling("");
    expect(screen.getByText(/^No workflow can be called yet\. Open one/)).toBeInTheDocument();
    act(() => useWorkflow.getState().updateIrNode("call", { parameters: { workflow_id: "lost" } }));
    expect(screen.queryByText(/^No workflow can be called yet/)).not.toBeInTheDocument();
  });

  it("stays shown on a step that already calls one no environment can call, which says it will fail and why", async () => {
    const picker = await openCalling("waits");
    expect(await screen.findByText(/^This step will fail: that workflow's live version has a Wait for event step/)).toBeInTheDocument();
    expect(screen.queryByText(/Not live/)).not.toBeInTheDocument();
    expect(picker).toHaveValue("waits");
  });
});

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowSettingsPage from "@/components/WorkflowSettingsPage";
import { useOrgs } from "@/store/useOrgs";
import { useWorkflow } from "@/store/useWorkflow";

const push = vi.fn();

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getWorkflow: vi.fn(() => Promise.resolve({ name: "Order intake" })),
  deleteWorkflow: vi.fn(),
  updateWorkflow: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/components/WorkflowDetail", () => ({
  useWorkflowContext: () => ({ workflowId: "wf-1", workflowName: "Order intake", setWorkflowName: vi.fn() }),
}));

describe("WorkflowSettingsPage name and description", () => {
  const name = () => screen.getByRole("textbox", { name: "Name" });
  const description = () => screen.getByRole("textbox", { name: "Description" });
  const save = () => screen.getByRole("button", { name: "Save changes" });
  const stored = (over: Partial<api.WorkflowDetailResponse>) => ({ name: "Order intake", ...over }) as api.WorkflowDetailResponse;

  it("shows the description that is saved, and clears it when it is emptied", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValueOnce(stored({ description: "Runs at six" }));
    vi.mocked(api.updateWorkflow).mockResolvedValueOnce(stored({}));
    render(<WorkflowSettingsPage />);
    await waitFor(() => expect(description()).toHaveValue("Runs at six"));
    await userEvent.clear(description());
    await userEvent.click(save());
    expect(api.updateWorkflow).toHaveBeenCalledWith("wf-1", { name: "Order intake", description: "" });
  });

  it("can't be saved without a name", async () => {
    render(<WorkflowSettingsPage />);
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.clear(name());
    expect(save()).toBeDisabled();
    expect(screen.getByText("A workflow needs a name.")).toBeInTheDocument();
  });

  it("saves nothing over settings it couldn't load, and loads them with Retry", async () => {
    vi.mocked(api.getWorkflow).mockRejectedValueOnce(new api.ApiError("Can't reach the server.", 0)).mockResolvedValueOnce(stored({ description: "Runs at six" }));
    render(<WorkflowSettingsPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the server.");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(description()).toHaveValue("Runs at six"));
  });
});

describe("WorkflowSettingsPage delete", () => {
  it.each([
    ["member", false],
    ["admin", true],
    ["owner", true],
  ])("is offered to who may: %s", async (role, may) => {
    useOrgs.setState({ orgs: [{ id: "org-1", name: "Vale Bakery", role, is_personal: false } as api.OrgSummary], loaded: true, activeOrgId: "org-1" });
    render(<WorkflowSettingsPage />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Delete workflow" }).hasAttribute("disabled")).toBe(!may);
    expect(screen.queryByText("Only an owner or admin of this organization can delete the workflow.") === null).toBe(may);
    act(() => useOrgs.setState({ orgs: [], loaded: false, activeOrgId: null }));
  });

  it("shows the delete in progress and blocks a second one until it settles", async () => {
    const listed = ["wf-1", "wf-2"].map((id) => ({ id }) as api.WorkflowSummary);
    useWorkflow.setState({ workflows: listed, dashboardTotal: 2 });
    let settle = (): void => undefined;
    vi.mocked(api.deleteWorkflow).mockReturnValueOnce(
      new Promise((resolve) => (settle = () => resolve({ status: "deleted" }))),
    );
    render(<WorkflowSettingsPage />);

    await userEvent.click(screen.getByRole("button", { name: "Delete workflow" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.type(within(dialog).getByRole("textbox"), "Order intake");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete workflow" }));

    const pending = await screen.findByRole("button", { name: /Deleting — removing its triggers from their apps/ });
    expect(pending).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(pending);
    expect(screen.queryByRole("dialog")).toBeNull();
    settle();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/"));
    expect(api.deleteWorkflow).toHaveBeenCalledTimes(1);
    // The dashboard it goes to shows what is loaded while it reloads.
    expect(useWorkflow.getState()).toMatchObject({ workflows: [{ id: "wf-2" }], dashboardTotal: 1 });
  });
});

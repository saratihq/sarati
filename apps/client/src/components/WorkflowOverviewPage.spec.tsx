import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowOverviewPage from "@/components/WorkflowOverviewPage";
import { useOrgs } from "@/store/useOrgs";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/workflows/wf-1/overview",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/WorkflowDetail", () => ({
  useWorkflowContext: () => ({ workflowId: "wf-1", workflowName: "Digest", setWorkflowName: vi.fn() }),
}));
vi.mock("@/components/ActivityFeed", () => ({ default: () => <p>Activity</p> }));
vi.mock("@/components/BranchSelector", () => ({ default: () => null }));
vi.mock("@/components/ConnectionHealthBanner", () => ({ default: () => null }));
vi.mock("@/components/EnvironmentsRail", () => ({ default: () => null }));
vi.mock("@/components/TriggerActivationCard", () => ({ default: () => null }));
vi.mock("@/components/DiffView", () => ({ default: () => null }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getWorkflow: vi.fn(),
  listBranches: vi.fn(),
  listTriggerActivations: vi.fn(),
  publishWorkflow: vi.fn(),
}));

const workflow = (live: number | null) =>
  ({
    id: "wf-1",
    name: "Digest",
    live_version: live,
    latest_version: 2,
    nodes: [],
    env_pointers: live === null ? [] : [{ environment: "production", version_id: `v-${live}`, version_number: live }],
  }) as unknown as Awaited<ReturnType<typeof api.getWorkflow>>;

beforeEach(() => {
  useOrgs.setState({ orgs: [], activeOrgId: null });
  vi.mocked(api.getWorkflow).mockResolvedValue(workflow(1));
  vi.mocked(api.listBranches).mockResolvedValue({
    workflow_id: "wf-1",
    branches: [{ name: "main", is_default: true, head_version_id: "v-2" }],
  } as unknown as Awaited<ReturnType<typeof api.listBranches>>);
  vi.mocked(api.listTriggerActivations).mockResolvedValue({ activations: [] });
});

describe("WorkflowOverviewPage: publishing by keyboard", () => {
  it("keeps focus in the page once the Publish it went back to is gone, never on the page body", async () => {
    const refetched = Promise.withResolvers<Awaited<ReturnType<typeof api.getWorkflow>>>();
    vi.mocked(api.publishWorkflow).mockResolvedValue({ live_version: 2 } as Awaited<ReturnType<typeof api.publishWorkflow>>);
    const user = userEvent.setup();
    render(<WorkflowOverviewPage />);
    const publish = await screen.findByRole("button", { name: "Publish v2" });
    act(() => publish.focus());

    await user.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "Publish v2" });
    vi.mocked(api.getWorkflow).mockReturnValue(refetched.promise);
    expect(within(dialog).getByRole("button", { name: "Publish v2" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(publish).toHaveFocus();

    await act(async () => refetched.resolve(workflow(2)));
    expect(screen.queryByRole("button", { name: "Publish v2" })).not.toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
    expect(screen.getByText("Activity").closest("[tabindex]")).toHaveFocus();
  });
});

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowOverviewPage from "@/components/WorkflowOverviewPage";
import { toast } from "@/lib/toast";
import { useOrgs } from "@/store/useOrgs";

let search = "";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/workflows/wf-1/overview",
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("@/components/WorkflowDetail", () => ({
  useWorkflowContext: () => ({ workflowId: "wf-1", workflowName: "Digest", setWorkflowName: vi.fn() }),
}));
vi.mock("@/components/ActivityFeed", () => ({
  default: ({ branch, onMerged, onTested, onBranchGone }: { branch: string; onMerged: (target: string) => void; onTested: () => void; onBranchGone: (branch: string) => void }) => (
    <>
      <p>Activity</p>
      <button onClick={() => onBranchGone(branch)}>Find {branch} gone</button>
      <button onClick={() => onMerged("main")}>Merge it</button>
      <button onClick={onTested}>Test it</button>
    </>
  ),
}));
vi.mock("@/components/BranchSelector", () => ({ default: () => null }));
vi.mock("@/components/ConnectionHealthBanner", () => ({ default: () => null }));
vi.mock("@/components/EnvironmentsRail", () => ({
  default: ({ onRetry }: { onRetry: () => void }) => <button onClick={onRetry}>Retry what runs</button>,
}));
vi.mock("@/components/TriggerActivationCard", () => ({ default: () => null }));
vi.mock("@/components/DiffView", () => ({ default: () => null }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getWorkflow: vi.fn(),
  listBranches: vi.fn(),
  listTriggerActivations: vi.fn(),
  listReviews: vi.fn(),
  getReview: vi.fn(),
  publishWorkflow: vi.fn(),
}));

const workflow = (live: number | null, source = "composer") =>
  ({
    source,
    id: "wf-1",
    name: "Digest",
    live_version: live,
    latest_version: 2,
    nodes: [],
    env_pointers: live === null ? [] : [{ environment: "production", version_id: `v-${live}`, version_number: live }],
  }) as unknown as Awaited<ReturnType<typeof api.getWorkflow>>;

beforeEach(() => {
  search = "";
  vi.mocked(api.getReview).mockResolvedValue({ last_test: null } as api.ReviewDetail);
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
    await waitFor(() => expect(publish).toHaveFocus());

    await act(async () => refetched.resolve(workflow(2)));
    expect(screen.queryByRole("button", { name: "Publish v2" })).not.toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
    expect(screen.getByText("Activity").closest("[tabindex]")).toHaveFocus();
  });
});

it("opens main in place of a branch that is gone, and says so", async () => {
  search = "branch=second";
  render(<WorkflowOverviewPage />);
  await userEvent.click(screen.getByRole("button", { name: "Find second gone" }));

  expect(screen.getByRole("button", { name: "Find main gone" })).toBeInTheDocument();
  expect(toast.info).toHaveBeenCalledExactlyOnceWith("“second” is gone; this is main");
});

it("gets Publish and the trigger's state back with the Retry for what runs, which failed with it", async () => {
  vi.mocked(api.getWorkflow).mockRejectedValueOnce(new Error("offline"));
  vi.mocked(api.listTriggerActivations).mockClear().mockRejectedValueOnce(new Error("offline"));
  render(<WorkflowOverviewPage />);
  await act(async () => {});
  expect(screen.queryByRole("button", { name: "Publish v2" })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Retry what runs" }));
  expect(await screen.findByRole("button", { name: "Publish v2" })).toBeInTheDocument();
  expect(api.listTriggerActivations).toHaveBeenCalledTimes(2);
});

it("says on a branch's page that Publish is about main", async () => {
  search = "branch=less-sugar";
  render(<WorkflowOverviewPage />);
  expect(await screen.findByRole("button", { name: "Publish main v2" })).toBeInTheDocument();
});

describe("WorkflowOverviewPage: the on/off switch", () => {
  const control = () => screen.queryByRole("switch", { name: "Workflow on or off" });

  it("offers none where nothing but a person starts the workflow, nor for a service from before it", async () => {
    for (const can_switch of [false, undefined]) {
      vi.mocked(api.getWorkflow).mockResolvedValue({ ...workflow(1), can_switch });
      const { unmount } = render(<WorkflowOverviewPage />);
      await screen.findByRole("button", { name: "Publish v2" });
      expect(control()).not.toBeInTheDocument();
      unmount();
    }
  });

  it("stands as the workflow does, and Publish says that it stays off", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValue({ ...workflow(1), can_switch: true, off_since: "2026-12-25T11:52:00.000Z" });
    render(<WorkflowOverviewPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Publish v2" }));
    expect(control()).not.toBeChecked();
    expect(screen.getByRole("dialog", { name: "Publish v2" })).toHaveTextContent("Nothing starts it until it is switched on.");
  });

  it("is held for a member of a team", async () => {
    useOrgs.setState({ orgs: [{ id: "acme", name: "Acme", role: "member", is_personal: false }] as never, activeOrgId: "acme" });
    vi.mocked(api.getWorkflow).mockResolvedValue({ ...workflow(1), can_switch: true });
    render(<WorkflowOverviewPage />);
    await waitFor(() => expect(control()).toHaveAttribute("aria-disabled", "true"));
    expect(control()).toBeChecked();
  });
});

describe("WorkflowOverviewPage on the example", () => {
  const strip = () => screen.queryByRole("region", { name: "Example" });
  const reviewIs = (status: string) =>
    vi.mocked(api.listReviews).mockResolvedValue({
      reviews: [{ id: "r1", status }],
    } as Awaited<ReturnType<typeof api.listReviews>>);

  it("says how to finish the review, and once it is merged what Production still runs", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValue(workflow(1, "example"));
    reviewIs("open");
    render(<WorkflowOverviewPage />);
    await waitFor(() => expect(strip()).toHaveTextContent("Check the change, approve it, then merge."));
    expect(strip()!.parentElement).toHaveClass("sticky", "top-0", "empty:hidden");

    reviewIs("merged");
    await userEvent.click(screen.getByRole("button", { name: "Merge it" }));
    await waitFor(() => expect(strip()).toHaveTextContent("Production still runs version 1 until you publish."));
  });

  it("says to fix the change as soon as its test fails", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValue(workflow(1, "example"));
    reviewIs("open");
    render(<WorkflowOverviewPage />);
    await waitFor(() => expect(strip()).toHaveTextContent("Check the change, approve it, then merge."));

    vi.mocked(api.getReview).mockResolvedValue({ last_test: { verdict: "red" }, last_test_current: true } as api.ReviewDetail);
    await userEvent.click(screen.getByRole("button", { name: "Test it" }));
    await waitFor(() => expect(strip()).toHaveTextContent("The test failed. Fix the change, then test it again."));
  });

  it("says nothing on any other workflow, a copy of the example included", async () => {
    reviewIs("open");
    render(<WorkflowOverviewPage />);
    await screen.findByRole("button", { name: "Publish v2" });

    expect(api.listReviews).not.toHaveBeenCalled();
    expect(strip()).toBeNull();
  });
});

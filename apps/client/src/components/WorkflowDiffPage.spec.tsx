import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowDiffPage from "@/components/WorkflowDiffPage";

const nav = vi.hoisted(() => ({ search: "", router: { push: vi.fn(), replace: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "wf-1" }),
  useSearchParams: () => new URLSearchParams(nav.search),
  usePathname: () => "/workflows/wf-1/compare",
  useRouter: () => nav.router,
}));
vi.mock("@/components/FlowCanvas", () => ({ default: () => <div data-testid="canvas" /> }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listBranches: vi.fn(),
  listVersions: vi.fn(),
  getVersionDiff: vi.fn(),
}));

const version = (n: number): api.WorkflowVersionSummary =>
  ({ id: `v${n}`, version_number: n, workflow_json: { nodes: [], connections: {} }, branch_name: "main", is_fork_point: false }) as unknown as api.WorkflowVersionSummary;

beforeEach(() => {
  vi.clearAllMocks();
  nav.search = "base=1&head=2";
  vi.mocked(api.listBranches).mockResolvedValue({
    workflow_id: "wf-1",
    branches: [{ id: "b1", name: "main", is_default: true, is_protected: false }],
  } as unknown as Awaited<ReturnType<typeof api.listBranches>>);
  vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf-1", versions: [version(1), version(2)] } as Awaited<
    ReturnType<typeof api.listVersions>
  >);
  vi.mocked(api.getVersionDiff).mockResolvedValue({ from_version: 1, to_version: 2, entries: [], summary: "No changes" });
});

describe("WorkflowDiffPage", () => {
  it("sits under the page header, so what focus scrolls to lands clear of it", async () => {
    render(<WorkflowDiffPage />);

    const header = await screen.findByRole("banner");
    expect(header).toHaveAttribute("data-page-header");
    expect(header).toHaveClass("sticky", "top-0", "h-[var(--orchestr-page-header-height)]");
    expect(within(header).getByRole("heading", { level: 1, name: "Compare versions" })).toBeInTheDocument();
    expect(within(header).getByRole("button", { name: "Back to workflow" })).toBeInTheDocument();
    expect(within(header).getByRole("combobox", { name: "Branch" })).toHaveValue("main");
  });
});

describe("WorkflowDiffPage on a branch", () => {
  const forkedFrom = (n: number) => ({ ...version(n), id: `main-${n}`, is_fork_point: true, fork_source_branch: "main" });
  const laneHolds = (...versions: api.WorkflowVersionSummary[]) =>
    vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf-1", versions });
  const chosen = () => Object.fromEntries(new URLSearchParams(String(nav.router.replace.mock.lastCall![0]).split("?")[1]));

  it.each([1, 4])("compares its only save with the version it was cut from, main's v%i", async (cutFrom) => {
    nav.search = "branch=lane";
    laneHolds(version(1), forkedFrom(cutFrom));
    render(<WorkflowDiffPage />);

    await waitFor(() => expect(nav.router.replace).toHaveBeenCalled());
    expect(chosen()).toEqual({ branch: "lane", from_branch: "main", to_branch: "lane", base: String(cutFrom), head: "1" });
  });

  it("compares its two newest saves once it has them", async () => {
    nav.search = "branch=lane";
    laneHolds(version(2), version(1), forkedFrom(4));
    render(<WorkflowDiffPage />);

    await waitFor(() => expect(nav.router.replace).toHaveBeenCalled());
    expect(chosen()).toEqual({ branch: "lane", base: "1", head: "2" });
  });

  it.each([
    ["lane", "/workflows/wf-1/overview?branch=lane"],
    ["main", "/workflows/wf-1/overview"],
  ])("goes back to the overview of %s when that branch has too few versions to compare", async (branch, overview) => {
    nav.search = `branch=${branch}`;
    laneHolds(forkedFrom(1));
    render(<WorkflowDiffPage />);

    fireEvent.click(await screen.findByRole("button", { name: /Back to overview/ }));
    expect(nav.router.push.mock.calls).toEqual([[overview]]);
  });

  it("asks for the version it was cut from by id, as its number is not one of the branch's", async () => {
    nav.search = "branch=lane&base=4&head=2";
    laneHolds(version(2), version(1), forkedFrom(4));
    render(<WorkflowDiffPage />);

    await waitFor(() => expect(api.getVersionDiff).toHaveBeenCalled());
    expect(vi.mocked(api.getVersionDiff).mock.calls).toEqual([
      ["wf-1", 4, 2, expect.objectContaining({ fromVersionId: "main-4", toVersionId: "v2" })],
    ]);
  });
});

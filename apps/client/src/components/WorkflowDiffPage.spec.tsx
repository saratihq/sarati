import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowDiffPage from "@/components/WorkflowDiffPage";

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "wf-1" }),
  useSearchParams: () => new URLSearchParams("base=1&head=2"),
  usePathname: () => "/workflows/wf-1/compare",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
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

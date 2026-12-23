import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowDiffPage from "@/components/WorkflowDiffPage";
import type { UnifiedNode } from "@/lib/diffHelpers";

const nav = vi.hoisted(() => ({ search: "", router: { push: vi.fn(), replace: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "wf-1" }),
  useSearchParams: () => new URLSearchParams(nav.search),
  usePathname: () => "/workflows/wf-1/compare",
  useRouter: () => nav.router,
}));
type CanvasProps = { preparsedNodes: UnifiedNode[]; highlightedNodeId: string | null; onNodeClick: (key: string) => void; opensOn?: UnifiedNode };
vi.mock("@/components/FlowCanvas", () => ({
  default: ({ preparsedNodes, highlightedNodeId, onNodeClick, opensOn }: CanvasProps) => (
    <ul aria-label="canvas" data-opens-on={opensOn?.name}>
      {preparsedNodes.map((n) => (
        <li key={n.key} aria-current={n.key === highlightedNodeId}>
          <button onClick={() => onNodeClick(n.key)}>{`${n.key} ${n.name} ${n.status}`}</button>
        </li>
      ))}
    </ul>
  ),
}));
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

  it("gives what is compared a row of its own under the bar while the screen is narrow, where long names wrap", async () => {
    nav.search = "from_branch=main&to_branch=feature_raise_the_limit&base=1&head=2";
    render(<WorkflowDiffPage />);

    const [inBar, below] = await screen.findAllByText("feature_raise_the_limit");
    expect(screen.getByRole("banner")).toContainElement(inBar);
    expect(inBar.closest(".hidden")).toHaveClass("lg:contents");
    expect(screen.getByRole("banner")).not.toContainElement(below);
    const row = below.closest(".lg\\:hidden");
    expect(row).toHaveClass("flex-wrap");
    await waitFor(() => expect(row).toHaveTextContent("No changes"));
    expect(below.parentElement).toHaveClass("max-lg:wrap-anywhere", "max-lg:flex-wrap");
    expect(below.parentElement!.parentElement).toHaveClass("max-lg:min-w-0");
  });
});

describe("WorkflowDiffPage with two steps of one name", () => {
  const step = (id: string, name: string, node_type = "gmail.send_message") => ({ id, name, node_type, position: { x: 0, y: 0 } });
  const compare = (base: unknown[], head: unknown[], entries: api.DiffEntry[], renames: api.RenamePair[] = []) => {
    const holding = (n: number, nodes: unknown[]) => ({ ...version(n), workflow_json: { nodes, edges: [] } });
    vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf-1", versions: [holding(1, base), holding(2, head)] });
    vi.mocked(api.getVersionDiff).mockResolvedValue({ from_version: 1, to_version: 2, entries, summary: "", renames });
    render(<WorkflowDiffPage />);
  };
  const lit = () =>
    screen.getAllByRole("list", { name: "canvas" }).map((canvas) => within(canvas).getAllByRole("listitem", { current: true }).map((li) => li.textContent));

  it("opens the one that is clicked, on either side, and lights it on both", async () => {
    const change = { operation: "modify_node", target_name: "Send email", name_shared: true, path: "parameters.to" };
    const steps = [step("mail_1", "Send email"), step("mail_2", "Send email", "slack.send_message")];
    compare(steps, steps, [
      { ...change, target_id: "mail_1", new_value: "ana" },
      { ...change, target_id: "mail_2", new_value: "ben" },
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "mail_2 Send email modified-old" }));

    const drawer = screen.getByRole("dialog", { name: "Diff for Send email" });
    expect(drawer).toHaveTextContent("slack.send_message · mail_2");
    expect(drawer).toHaveTextContent("ben");
    expect(drawer).not.toHaveTextContent("ana");
    expect(lit()).toEqual([["mail_2 Send email modified-old"], ["mail_2 Send email modified-new"]]);
  });

  it("lights a renamed step on both sides, though the new version has it under another id", async () => {
    compare(
      [step("old", "Send")],
      [step("new", "Send email")],
      [{ operation: "rename_node", target_id: "new", target_name: "Send email", path: "name", old_value: "Send", new_value: "Send email" }],
      [{ old_id: "old", old_name: "Send", new_id: "new", new_name: "Send email" }],
    );
    fireEvent.click(await screen.findByRole("button", { name: "new Send modified-old" }));
    expect(screen.getByRole("dialog", { name: "Diff for Send email" })).toBeInTheDocument();
    expect(lit()).toEqual([["new Send modified-old"], ["new Send email modified-new"]]);
  });
});

describe("WorkflowDiffPage while the changes load", () => {
  const steps = ["Read", "Check", "Charge"].map((name, i) => ({ id: name, name, node_type: "orchestr:code", position: { x: i * 300, y: 0 } }));
  const canvases = () => screen.queryAllByRole("list", { name: "canvas" });
  const open = async (width: number) => {
    vi.stubGlobal("innerWidth", width);
    const holding = (n: number) => ({ ...version(n), workflow_json: { nodes: steps, edges: [] } });
    vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf-1", versions: [holding(1), holding(2)] });
    const answer = Promise.withResolvers<api.DiffResponse>();
    vi.mocked(api.getVersionDiff).mockReturnValue(answer.promise);
    render(<WorkflowDiffPage />);
    await screen.findAllByText("Head");
    return () => {
      const entries = [{ operation: "modify_node", target_id: "Charge", target_name: "Charge", path: "parameters.code" } as api.DiffEntry];
      answer.resolve({ from_version: 1, to_version: 2, entries, summary: "" });
    };
  };
  afterEach(() => vi.unstubAllGlobals());

  it("holds a phone's canvases back until the first change is known, with a loader in their place, and opens both on it", async () => {
    const load = await open(390);
    expect(canvases()).toHaveLength(0);
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();

    load();
    await waitFor(() => expect(canvases().map((c) => c.dataset.opensOn)).toEqual(["Charge", "Charge"]));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows a wider screen's at once", async () => {
    await open(1024);
    expect(canvases()).toHaveLength(2);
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

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowDiffPage from "@/components/WorkflowDiffPage";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import type { UnifiedNode } from "@/lib/diffHelpers";
import { toast } from "@/lib/toast";

const nav = vi.hoisted(() => ({ search: "", router: { push: vi.fn(), replace: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "wf-1" }),
  useSearchParams: () => new URLSearchParams(nav.search),
  usePathname: () => "/workflows/wf-1/compare",
  useRouter: () => nav.router,
}));
type CanvasProps = {
  preparsedNodes: UnifiedNode[];
  highlightedNodeId: string | null;
  onNodeClick: (key: string) => void;
  onNodeKeyOpen: (key: string) => void;
  opensOn?: UnifiedNode;
  syncedViewport: { x: number } | null;
  onViewportChange: (viewport: { x: number; y: number; zoom: number }) => void;
};
vi.mock("@/components/FlowCanvas", () => ({
  default: ({ preparsedNodes, highlightedNodeId, onNodeClick, onNodeKeyOpen, opensOn, syncedViewport, onViewportChange }: CanvasProps) => (
    <ul
      aria-label="canvas"
      data-opens-on={opensOn?.name}
      data-x={syncedViewport?.x}
      onWheel={() => onViewportChange({ x: 77, y: 0, zoom: 1 })}
    >
      {preparsedNodes.map((n) => (
        <li key={n.key} aria-current={n.key === highlightedNodeId}>
          <button onClick={() => onNodeClick(n.key)} onKeyDown={() => onNodeKeyOpen(n.key)}>{`${n.key} ${n.name} ${n.status}`}</button>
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

  it("keeps the way back when it can't load, for the versions as for the diff", async () => {
    vi.mocked(api.listVersions).mockRejectedValueOnce(new Error("Couldn't reach the server"));
    const user = userEvent.setup();
    const { unmount } = render(<WorkflowDiffPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach the server");
    expect(screen.getByRole("heading", { level: 1, name: "Compare versions" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back to workflow" }));
    expect(nav.router.push).toHaveBeenLastCalledWith("/workflows/wf-1/overview");
    unmount();

    nav.search = "branch=raise&base=1&head=2";
    vi.mocked(api.getVersionDiff).mockRejectedValueOnce(new Error("Too big to compare"));
    render(<WorkflowDiffPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Too big to compare");
    await user.click(screen.getByRole("button", { name: "Back to workflow" }));
    expect(nav.router.push).toHaveBeenLastCalledWith("/workflows/wf-1/overview?branch=raise");
  });

  it("holds its Retry while the versions load again, says so afresh when that fails, and hands focus to the canvases once they load", async () => {
    type Versions = Awaited<ReturnType<typeof api.listVersions>>;
    const again = Promise.withResolvers<Versions>();
    const last = Promise.withResolvers<Versions>();
    vi.mocked(api.listVersions)
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockReturnValueOnce(again.promise)
      .mockReturnValueOnce(last.promise);
    const user = userEvent.setup();
    render(<WorkflowDiffPage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(api.listVersions).toHaveBeenCalledTimes(2);
    await act(async () => again.reject(new Error("Couldn't reach the server")));
    expect(added).toEqual(["Couldn't reach the server"]);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve({ workflow_id: "wf-1", versions: [version(1), version(2)] } as Versions));
    const canvases = await screen.findAllByRole("list", { name: "canvas" });
    expect(document.body).not.toHaveFocus();
    for (const canvas of canvases) expect(document.activeElement).toContainElement(canvas);
    expect(document.activeElement).not.toContainElement(screen.getByRole("banner"));
    expect(api.getVersionDiff).toHaveBeenCalledTimes(1);
  });

  it("asks for the diff again, and not for the versions, when only the diff failed", async () => {
    vi.mocked(api.getVersionDiff).mockRejectedValueOnce(new Error("Too big to compare"));
    const user = userEvent.setup();
    render(<WorkflowDiffPage />);

    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findAllByRole("list", { name: "canvas" })).toHaveLength(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(api.getVersionDiff).toHaveBeenCalledTimes(2);
    expect(api.listVersions).toHaveBeenCalledTimes(1);
  });

  it("hands focus to what it says instead when a Retry finds too few versions to compare", async () => {
    vi.mocked(api.listVersions)
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockResolvedValueOnce({ workflow_id: "wf-1", versions: [version(1)] } as Awaited<ReturnType<typeof api.listVersions>>);
    const user = userEvent.setup();
    render(<WorkflowDiffPage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());

    await user.keyboard("{Enter}");
    const back = await screen.findByRole("button", { name: "← Back to overview" });
    await waitFor(() => expect(document.body).not.toHaveFocus());
    expect(document.activeElement).toContainElement(back);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each(["answers", "fails"])("takes only the last comparison asked for when an earlier one %s after it", async (how) => {
    const first = Promise.withResolvers<api.DiffResponse>();
    vi.mocked(api.getVersionDiff).mockReturnValueOnce(first.promise);
    const { rerender } = render(<WorkflowDiffPage />);
    await waitFor(() => expect(api.getVersionDiff).toHaveBeenCalledTimes(1));

    nav.search = "base=2&head=1";
    rerender(<WorkflowDiffPage />);
    expect(await screen.findAllByText("No changes")).not.toHaveLength(0);
    await act(async () => {
      if (how === "fails") first.reject(new Error("Too big to compare"));
      else first.resolve({ from_version: 1, to_version: 2, entries: [{ operation: "add_node", target_id: "n9" }], summary: "1 change" } as unknown as api.DiffResponse);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getAllByText("No changes")).not.toHaveLength(0);
  });

  it.each(["answers", "fails"])("keeps the branch last picked when an earlier one's versions %s after it", async (how) => {
    type Versions = Awaited<ReturnType<typeof api.listVersions>>;
    const first = Promise.withResolvers<Versions>();
    vi.mocked(api.listVersions).mockReturnValueOnce(first.promise);
    const { rerender } = render(<WorkflowDiffPage />);

    nav.search = "branch=raise&base=1&head=2";
    rerender(<WorkflowDiffPage />);
    expect(await screen.findAllByRole("list", { name: "canvas" })).toHaveLength(2);
    await act(async () => {
      if (how === "fails") first.reject(new Error("Couldn't reach the server"));
      else first.resolve({ workflow_id: "wf-1", versions: [] } as unknown as Versions);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getAllByRole("list", { name: "canvas" })).toHaveLength(2);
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

describe("WorkflowDiffPage on a branch that is gone", () => {
  const there = (...names: string[]) => ({ workflow_id: "wf-1", branches: names.map((name) => ({ id: name, name, is_default: name === "main", is_protected: false })) });
  const said = () => vi.spyOn(toast, "info").mockClear();
  beforeEach(() => {
    vi.mocked(api.listBranches).mockResolvedValue(there("main", "lane"));
    vi.mocked(api.listVersions).mockImplementation(async (_, branch) => {
      if (!["main", "lane"].includes(branch!)) throw new api.ApiError(`Branch not found: ${branch}`, 404);
      return { workflow_id: "wf-1", versions: [version(1), version(2)] };
    });
  });

  it.each([
    ["branch=second&base=1&head=2", "/workflows/wf-1/compare", "There is no branch “second” now; this is main"],
    ["branch=second&from_branch=main&to_branch=second&base=1&head=1", "/workflows/wf-1/compare", "There is no branch “second” now; this is main"],
    ["branch=second&from_branch=first&to_branch=second&base=1&head=1", "/workflows/wf-1/compare", "There is no branch “second” now; this is main"],
    ["branch=lane&from_branch=first&to_branch=lane&base=1&head=1", "/workflows/wf-1/compare?branch=lane", "There is no branch “first” now; this is lane"],
  ])("opens what is left of %s and says so, with only the loader until then", async (address, opened, words) => {
    const info = said();
    nav.search = address;
    const added = alertsAdded();
    const { rerender } = render(<WorkflowDiffPage />);
    await waitFor(() => expect(nav.router.replace).toHaveBeenCalledExactlyOnceWith(opened));
    expect(info).toHaveBeenCalledExactlyOnceWith(words);
    expect(added).toEqual([]);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();

    nav.search = `${opened.split("?")[1] ?? ""}&base=1&head=2`;
    rerender(<WorkflowDiffPage />);
    expect(await screen.findAllByRole("list", { name: "canvas" })).toHaveLength(2);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("says what failed when nobody can tell which branches there are", async () => {
    const info = said();
    nav.search = "branch=second";
    vi.mocked(api.listBranches).mockRejectedValue(new Error("offline"));
    render(<WorkflowDiffPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Branch not found: second");
    expect(nav.router.replace).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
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
    expect(drawer).toHaveTextContent("Slack · Send message mail_2");
    expect(drawer).toHaveTextContent("ben");
    expect(drawer).not.toHaveTextContent("ana");
    expect(lit()).toEqual([["mail_2 Send email modified-old"], ["mail_2 Send email modified-new"]]);
  });

  it.each([0, 1])("opens a changed step by its key too, on side %i", async (side) => {
    const steps = [step("mail_1", "Send email")];
    compare(steps, steps, [{ operation: "modify_node", target_id: "mail_1", target_name: "Send email", path: "parameters.to", new_value: "ana" }]);
    fireEvent.keyDown((await screen.findAllByRole("button", { name: /mail_1 Send email modified/ }))[side], { key: "Enter" });

    expect(screen.getByRole("dialog", { name: "Diff for Send email" })).toHaveTextContent("ana");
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

  const pick = async (width: number) => {
    vi.stubGlobal("innerWidth", width);
    nav.search = "base=2&head=3";
    const holding = (n: number) => ({ ...version(n), workflow_json: { nodes: steps, edges: [] } });
    vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf-1", versions: [holding(1), holding(2), holding(3)] });
    const changing = (name?: string): api.DiffResponse => ({
      from_version: 1,
      to_version: 2,
      entries: name ? [{ operation: "modify_node", target_id: name, target_name: name, path: "parameters.code" } as api.DiffEntry] : [],
      summary: "",
    });
    vi.mocked(api.getVersionDiff).mockResolvedValueOnce(changing("Check"));
    const { rerender } = render(<WorkflowDiffPage />);
    await waitFor(() => expect(canvases().map((c) => c.dataset.opensOn)).toEqual(["Check", "Check"]));
    fireEvent.wheel(canvases()[0]);
    expect(canvases().map((c) => c.dataset.x)).toEqual(["77", "77"]);

    return async (search: string, name?: string) => {
      const answer = Promise.withResolvers<api.DiffResponse>();
      vi.mocked(api.getVersionDiff).mockReturnValueOnce(answer.promise);
      const before = canvases();
      nav.search = search;
      rerender(<WorkflowDiffPage />);
      const whileLoading = canvases();
      await act(async () => answer.resolve(changing(name)));
      return { before, whileLoading, after: canvases() };
    };
  };

  it("draws a phone's canvases anew on the change of each pair picked, or on the first steps where a pair has none", async () => {
    const compare = await pick(390);

    const one = await compare("base=1&head=2", "Charge");
    expect(one.whileLoading).toHaveLength(0);
    expect(one.after.map((c) => [c.dataset.opensOn, c.dataset.x])).toEqual([["Charge", undefined], ["Charge", undefined]]);

    const none = await compare("base=1&head=3");
    expect(none.whileLoading).toHaveLength(0);
    expect(none.after.map((c) => [c.dataset.opensOn, c.dataset.x])).toEqual([[undefined, undefined], [undefined, undefined]]);
  });

  it("keeps a wider screen's canvases, and where they were moved to, when another pair is picked", async () => {
    const { before, whileLoading, after } = await (await pick(1024))("base=1&head=2", "Charge");
    expect(whileLoading).toEqual(before);
    expect(after).toEqual(before);
    expect(after.map((c) => c.dataset.x)).toEqual(["77", "77"]);
  });

  it("still has its canvases on a phone that was wide while the pair was picked", async () => {
    const compare = await pick(1024);
    await compare("base=1&head=2", "Charge");
    vi.stubGlobal("innerWidth", 390);
    fireEvent.click(within(canvases()[1]).getByRole("button", { name: /Charge/ }));
    expect(screen.getByRole("dialog", { name: "Diff for Charge" })).toBeInTheDocument();
    expect(screen.getAllByRole("list", { name: "canvas", hidden: true })).toHaveLength(2);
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

  const own = (n: number) => ({ ...version(n), branch_name: "lane", commit_message: `Save ${n}` });
  const picker = (side: string) => screen.findByRole<HTMLSelectElement>("combobox", { name: side });

  it("names the version it was cut from with the branch that one is on, in both pickers", async () => {
    nav.search = "branch=lane&base=1&head=2";
    laneHolds(own(2), own(1), { ...forkedFrom(2), commit_message: "On main" });
    render(<WorkflowDiffPage />);

    for (const side of ["Base", "Head"]) {
      const names = within(await picker(side)).getAllByRole("option").map((o) => o.textContent);
      expect(names).toEqual(["v2 — Save 2", "v1 — Save 1", "main v2 — On main"]);
    }
  });

  it("doesn't take the version it was cut from for one of its own once the branch that one was on is deleted", async () => {
    nav.search = "branch=lane&base=main-1&head=1";
    laneHolds(own(1), { ...forkedFrom(1), branch_name: null, fork_source_branch: null });
    render(<WorkflowDiffPage />);

    const base = await picker("Base");
    expect(within(base).getAllByRole("option").map((o) => o.textContent)).toEqual(["v1 — Save 1", "deleted branch v1"]);
    expect(base.nextElementSibling).toHaveTextContent("deleted branchv1");
    expect((await picker("Head")).nextElementSibling).toHaveTextContent("lanev1Save 1");
  });

  it.each([
    ["Base", "base", ["wf-1", 2, 3, { fromVersionId: "main-2", toVersionId: "v3" }]],
    ["Head", "head", ["wf-1", 1, 2, { fromVersionId: "v1", toVersionId: "main-2" }]],
  ])("compares the version it was cut from once that is picked as %s, though its number is one of the branch's too", async (side, at, [id, from, to, versions]) => {
    nav.search = "branch=lane&base=1&head=3";
    laneHolds(own(3), own(2), own(1), forkedFrom(2));
    const { rerender } = render(<WorkflowDiffPage />);

    await userEvent.selectOptions(await picker(side), "main v2");
    expect(chosen()).toMatchObject({ [at]: "main-2" });
    nav.search = String(nav.router.replace.mock.lastCall![0]).split("?")[1];
    rerender(<WorkflowDiffPage />);

    expect((await picker(side)).selectedOptions[0]).toHaveTextContent("main v2");
    await waitFor(() =>
      expect(api.getVersionDiff).toHaveBeenLastCalledWith(id, from, to, expect.objectContaining(versions)),
    );
  });

  it("keeps a version's plain number in the address where nothing else has it", async () => {
    nav.search = "branch=lane&base=1&head=3";
    laneHolds(own(3), own(2), own(1), forkedFrom(4));
    render(<WorkflowDiffPage />);

    await userEvent.selectOptions(await picker("Base"), "v2 — Save 2");
    expect(chosen()).toMatchObject({ base: "2" });
    await userEvent.selectOptions(await picker("Base"), "main v4");
    expect(chosen()).toMatchObject({ base: "4" });
  });

  it.each([
    [1, "main-1"],
    [4, "4"],
  ])("takes the version it was cut from, main's v%i, where the address asks for one that isn't there and the branch has one save", async (cutFrom, base) => {
    nav.search = "branch=lane&base=9&head=1";
    laneHolds(own(1), forkedFrom(cutFrom));
    render(<WorkflowDiffPage />);

    await waitFor(() => expect(nav.router.replace).toHaveBeenCalled());
    expect(chosen()).toMatchObject({ base, head: "1" });
  });

  it("compares two versions of one number, but not a version with itself", async () => {
    nav.search = "branch=lane&base=main-2&head=2";
    laneHolds(own(2), own(1), forkedFrom(2));
    const { rerender } = render(<WorkflowDiffPage />);
    await waitFor(() => expect(api.getVersionDiff).toHaveBeenCalledOnce());

    nav.search = "branch=lane&base=2&head=2";
    rerender(<WorkflowDiffPage />);
    await picker("Base");
    await act(async () => {});
    expect(api.getVersionDiff).toHaveBeenCalledOnce();
  });

  it("says the version's own branch beside the picker on a wide screen only, and gives the picker that room on a narrow one", async () => {
    nav.search = "branch=lane&base=4&head=2";
    laneHolds(own(2), own(1), forkedFrom(4));
    render(<WorkflowDiffPage />);

    const label = (await picker("Base")).nextElementSibling;
    expect(label).toHaveTextContent("mainv4");
    expect(label).toHaveClass("hidden", "lg:flex");
    expect((await picker("Head")).nextElementSibling).toHaveTextContent("lanev2Save 2");
    expect(await picker("Base")).toHaveClass("max-lg:flex-1");
  });
});

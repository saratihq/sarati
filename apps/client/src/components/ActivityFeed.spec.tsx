import { useRef, type ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as environments from "@/api/environments";
import * as variables from "@/api/variables";
import ActivityFeed from "@/components/ActivityFeed";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import { toast } from "@/lib/toast";
import { useKeepFocus } from "@/lib/useKeepFocus";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listVersions: vi.fn(),
  listReviews: vi.fn(),
  listBranches: vi.fn(),
  getReview: vi.fn(),
  getVersionDiff: vi.fn(),
  mergeBranch: vi.fn(),
  updateBranch: vi.fn(),
  approveReview: vi.fn(),
  createReview: vi.fn(),
  addReviewComment: vi.fn(),
  mergeReview: vi.fn(),
  closeReview: vi.fn(),
  testReviewBranch: vi.fn(),
  promoteToEnvironment: vi.fn(),
  getWorkflow: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("@/api/variables", async (importOriginal) => ({ ...(await importOriginal<typeof variables>()), listVariables: vi.fn() }));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof environments>()),
  listEnvironments: vi.fn(),
}));

const review: api.ReviewSummary = {
  id: "r1",
  title: "lane → main",
  status: "open",
  source_branch: "lane",
  target_branch: "main",
  created_at: "2026-10-08T09:00:00.000Z",
  updated_at: "2026-10-08T09:00:00.000Z",
  comment_count: 0,
  approval_count: 1,
};

const laneVersions = {
  workflow_id: "wf",
  env_pointers: [],
  versions: [
    { id: "v-lane", version_number: 1, workflow_json: {}, tags: ["latest"], parent_id: "v-main", branch_name: "lane" },
  ],
};

const approvedDetail: api.ReviewDetail = {
  ...review,
  status: "approved",
  comments: [],
  approvals: [],
  last_test: null,
  source_head_version_id: "v-lane-2",
  target_head_version_id: "v-main",
  up_to_date: false,
  target_protected: true,
  approval_current: false,
  approval_stale_reason: "moved",
  merge_blocked_by_test: null,
};

const failing: api.ReviewTestSummary = {
  verdict: "red",
  tested_at: "2026-10-08T10:00:00.000Z",
  environment_id: null,
  source_version_id: "v-lane",
  target_version_id: "v-main",
  base: { run_id: "base-run", status: "completed", error: null },
  head: { run_id: "head-run", status: "error", error: "boom" },
  regression: { changed: [], added: [], removed: [] },
};

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf", versions: [], env_pointers: [] } as never);
  vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [review] });
  vi.mocked(environments.listEnvironments).mockResolvedValue([] as never);
  vi.mocked(api.getWorkflow).mockResolvedValue({ org_id: "org-a" } as never);
});

/** The button, once the page lets it be pressed. */
const ready = async (name: string) => {
  await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
  return screen.getByRole("button", { name });
};

describe("ActivityFeed on a branch that is gone", () => {
  const refused = new api.ApiError("Branch not found: second", 404);
  const list = (...names: string[]) => ({ workflow_id: "wf", branches: names.map((name) => ({ id: name, name, is_default: name === "main", is_protected: false })) });
  const onBranchGone = vi.fn();
  const feed = (branch = "second") => (
    <ActivityFeed workflowId="wf" branch={branch} refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} onBranchGone={onBranchGone} />
  );
  beforeEach(() => {
    onBranchGone.mockReset();
    vi.mocked(api.listVersions).mockRejectedValue(refused);
    vi.mocked(api.listBranches).mockResolvedValue(list("main", "lane"));
  });

  it("has the page open another, and calls it no failure on the way", async () => {
    const added = alertsAdded();
    render(feed());
    await waitFor(() => expect(onBranchGone).toHaveBeenCalledExactlyOnceWith("second"));
    expect(added).toEqual([]);
  });

  it.each([
    ["the branch is there", refused, () => list("main", "second")],
    ["nobody can tell which there are", refused, () => Promise.reject(new Error("offline"))],
    ["something else went wrong", new Error("Branch not found: second"), () => list("main")],
  ])("says what failed when %s", async (_, failure, branches) => {
    vi.mocked(api.listVersions).mockRejectedValue(failure);
    vi.mocked(api.listBranches).mockImplementation(async () => branches());
    render(feed());
    expect(await screen.findByRole("alert")).toHaveTextContent('Couldn\'t load "second", so you can\'t review or merge it yet: Branch not found: second');
    expect(onBranchGone).not.toHaveBeenCalled();
  });

  it("leaves the page on a branch picked while it was finding out", async () => {
    const asked = Promise.withResolvers<ReturnType<typeof list>>();
    vi.mocked(api.listBranches).mockReturnValue(asked.promise);
    const { rerender } = render(feed());
    await act(async () => {});
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions);
    rerender(feed("lane"));
    await act(async () => asked.resolve(list("main", "lane")));
    expect(onBranchGone).not.toHaveBeenCalled();
    expect(await ready("Merge into main")).toBeInTheDocument();
  });
});

describe("ActivityFeed review card", () => {
  it("shows a review's whole title, and wraps the line under it, at every width", async () => {
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [{ ...review, author_name: "Ada" }] });
    render(<ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />);

    const title = await screen.findByText("lane → main", { selector: ".font-semibold" });
    expect(title).toHaveClass("min-w-0", "wrap-anywhere");
    expect(title).not.toHaveClass("truncate");
    expect(screen.getByText("by Ada").parentElement).toHaveClass("flex-wrap", "wrap-anywhere");
  });

  it("names the key or agent after its person, on a version, a review and a comment, and nothing more for a person or an unrecorded maker", async () => {
    const key = { kind: "api_key", name: "Nightly CI", client_id: null } as const;
    const agent = { kind: "agent", name: null, client_id: "https://agent.example/client.json" } as const;
    const nameless = { kind: "agent", name: null, client_id: "8b1f2d0e" } as const;
    const person = { kind: "person", name: null, client_id: null } as const;
    const version = (n: number, made_by: api.MadeBy | null) => ({ id: `v${n}`, version_number: n, workflow_json: {}, author: `Ada ${n}`, made_by });
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf",
      env_pointers: [],
      versions: [version(3, key), version(2, person), version(1, null)],
    });
    const byAgent = { ...review, author_name: "Maya", made_by: agent };
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [byAgent] });
    vi.mocked(api.getReview).mockResolvedValue({
      ...approvedDetail,
      ...byAgent,
      comments: [{ id: "c1", body: "Looks good", author_name: "Bo", made_by: nameless, created_at: "2026-10-08T10:00:00.000Z" }] as never,
    });
    vi.mocked(api.getVersionDiff).mockReturnValueOnce(new Promise(() => {}));
    render(<ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />);

    const line = (text: RegExp): string | null => screen.getByText((_, el) => text.test(el?.textContent ?? "") && !Array.from(el!.children).some((c) => text.test(c.textContent ?? ""))).textContent;
    expect(await screen.findByText("Looks good")).toBeInTheDocument();
    expect(line(/^by Maya/)).toBe("by Maya via Assistant agent.example");
    expect(line(/^by Ada 3/)).toBe("by Ada 3 via Key Nightly CI");
    expect(line(/^by Ada 2/)).toBe("by Ada 2");
    expect(line(/^by Ada 1/)).toBe("by Ada 1");
    expect(screen.getByText("Bo").parentElement).toHaveTextContent(/^Bo via Assistant(?! agent)/);
  });

  it.each([
    ["a short card in the middle", 100, "center"],
    ["a tall card at its title", 700, "start"],
  ])("opens a linked review with %s", async (_, height, block) => {
    const measured = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(height);
    vi.mocked(api.getReview).mockResolvedValue(approvedDetail);
    render(<ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />);

    await vi.waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ behavior: "smooth", block }));
    measured.mockRestore();
  });

  it("opens a linked review once Retry has loaded the feed, when the first load failed", async () => {
    vi.mocked(api.listVersions).mockRejectedValueOnce(new Error("down"));
    vi.mocked(api.getReview).mockResolvedValue(approvedDetail);
    render(<ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Retry" }));
    await vi.waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledOnce());
  });

  it("reads whether a review is still open from the same answer as its merge gate", async () => {
    // The list still says open; the detail — the gate's own answer — says it was closed since.
    vi.mocked(api.getReview).mockResolvedValue({
      ...review,
      status: "closed",
      comments: [],
      approvals: [],
      last_test: failing,
      source_head_version_id: "v-lane",
      target_head_version_id: "v-main",
      up_to_date: false,
      target_protected: true,
      merge_blocked_by_test: null,
    });
    render(
      <ActivityFeed
        workflowId="wf"
        branch="main"
        refreshKey={0}
        onChanged={vi.fn()}
        onMerged={vi.fn()}
        initialReviewId="r1"
      />,
    );

    expect(await screen.findByText("Failing")).toBeInTheDocument();
    expect(screen.getByText("closed")).toBeInTheDocument();
    expect(screen.queryByText(/no longer blocks merging/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Test this branch" })).not.toBeInTheDocument();
  });
});

describe("the variables a review's branch starts to use", () => {
  const added = [{ name: "channel", node_id: "post", node_name: "Post" }];
  const entries = [{ operation: "modify_node", target_id: "post", target_name: "Post", path: "parameters.channel", old_value: "#sales", new_value: "{{$vars.channel}}" }];
  const open = (variables_added: api.DiffResponse["variables_added"], detail: Partial<api.ReviewDetail> = {}) => {
    vi.mocked(api.listVersions).mockResolvedValue({ ...laneVersions, env_pointers: [{ environment: "staging", version_id: "v-main", version_number: 1 }] });
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, ...detail });
    vi.mocked(api.getVersionDiff).mockResolvedValue({ from_version: 1, to_version: 2, entries, summary: "", variables_added } as api.DiffResponse);
    vi.mocked(environments.listEnvironments).mockResolvedValue({
      environments: [
        { id: "e-uat", name: "uat", is_prod: false },
        { id: "e-prod", name: "production", is_prod: true },
        { id: "e-stag", name: "staging", is_prod: false },
      ],
    } as never);
    vi.mocked(variables.listVariables).mockResolvedValue([{ name: "channel", type: "text", default_value: null, values: {} }]);
    render(<ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />);
  };

  beforeEach(() => void vi.mocked(variables.listVariables).mockReset());

  it("are listed under its changes with their workspace's values, and where the branch can't go live for want of one", async () => {
    open(added);
    const table = await screen.findByRole("table", { name: "Variables this branch starts to use" });
    expect(screen.getByRole("group", { name: "Changes" })).toContainElement(table);
    expect(variables.listVariables).toHaveBeenCalledExactlyOnceWith("org-a");
    expect(within(table).getAllByRole("columnheader").map((head) => head.textContent)).toEqual(["Name", "Default", "production", "uat", "staging"]);
    // uat runs no version of it, so nothing is said of it.
    expect(screen.getAllByText(/has no value for/).map((line) => line.textContent)).toEqual([
      "production has no value for channel, so this can't go live there until it is set. Set it in Variables",
      "staging has no value for channel, so this can't go live there until it is set. Set it in Variables",
    ]);
  });

  it("aren't asked for when it starts to use none, or by a service that doesn't say", async () => {
    open([]);
    expect(await screen.findByText("Channel")).toBeInTheDocument();
    expect(screen.queryByText("Variables this branch starts to use")).not.toBeInTheDocument();
    expect(variables.listVariables).not.toHaveBeenCalled();
  });

  it("aren't shown on a closed one", async () => {
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [{ ...review, status: "closed" }] });
    open(added, { status: "closed" });
    expect(await screen.findByText("Channel")).toBeInTheDocument();
    expect(variables.listVariables).not.toHaveBeenCalled();
  });
});

describe("ActivityFeed's comment box", () => {
  it("keeps the focus on Comment while it posts and once it has", async () => {
    vi.mocked(api.getReview).mockResolvedValue(approvedDetail);
    const answer = Promise.withResolvers<api.ReviewComment>();
    vi.mocked(api.addReviewComment).mockReturnValue(answer.promise);
    render(<ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />);
    await userEvent.type(await screen.findByPlaceholderText("Leave a comment"), "Looks good");
    await userEvent.tab();
    await userEvent.keyboard("{Enter}{Enter}");

    expect(screen.getByRole("button", { name: "Posting..." })).toHaveFocus();
    await act(async () => answer.resolve({ id: "c1", body: "Looks good", author_name: "Maya", created_at: "2026-10-08T10:00:00.000Z" } as api.ReviewComment));
    expect(screen.getByRole("button", { name: "Comment" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(api.addReviewComment).toHaveBeenCalledTimes(1);
  });
});

describe("ActivityFeed on a merged review", () => {
  const version = (id: string, version_number: number, parent_id: string | null) => ({
    id,
    version_number,
    parent_id,
    workflow_json: {},
    tags: [],
    branch_name: "main",
  });
  const main = [version("v-3", 3, "v-2"), version("v-2", 2, "v-1"), version("v-1", 1, null)];
  const mergedInto = (merged_version_id: string | null | undefined) => {
    const ended = { ...review, status: "merged" };
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [ended] });
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, ...ended, merged_version_id, up_to_date: true });
  };
  const open = async () => {
    render(<ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />);
    await screen.findByText("No comments yet.");
  };
  const says = () => screen.queryByText("What the merge changed on main:");

  beforeEach(() => {
    vi.mocked(api.listVersions).mockReset();
    vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf", env_pointers: [], versions: main });
    vi.mocked(api.getVersionDiff).mockReset();
    vi.mocked(api.getVersionDiff).mockResolvedValue({
      from_version: 1,
      to_version: 2,
      from_branch: "main",
      to_branch: "main",
      entries: [{ operation: "modify_node", target_id: "a", target_name: "Announce", path: "parameters.text", old_value: "x", new_value: "y" }],
      summary: "1 change",
    });
  });

  it("shows what its own merge changed on the target, though the target has moved on", async () => {
    mergedInto("v-2");
    await open();

    expect(await screen.findByText("1 change — main v1 → main v2")).toBeInTheDocument();
    expect(says()).toBeInTheDocument();
    expect(screen.getByText("Announce")).toBeInTheDocument();
    expect(vi.mocked(api.getVersionDiff).mock.calls).toEqual([
      ["wf", 1, 2, { fromVersionId: "v-1", toVersionId: "v-2", fromBranch: "main", toBranch: "main" }],
    ]);
    expect(api.listVersions).not.toHaveBeenCalledWith("wf", "lane");
  });

  it.each([
    ["the merge brought nothing, or its version is gone", null],
    ["the service doesn't name a version", undefined],
    ["the version isn't on the target any more", "v-9"],
    ["the version before it is gone", "v-1"],
  ])("says nothing about changes when %s", async (_, merged) => {
    mergedInto(merged);
    await open();
    await act(async () => {});

    expect(says()).toBeNull();
    expect(screen.queryByText("No changes")).toBeNull();
    expect(screen.queryByText(/couldn't be loaded|Couldn't load/)).toBeNull();
    expect(api.getVersionDiff).not.toHaveBeenCalled();
  });

  it("says so when the change can't be loaded, and loads it on reopening", async () => {
    mergedInto("v-2");
    let down = true;
    vi.mocked(api.listVersions).mockImplementation(async (_, branch) => {
      if (branch === "main" && down) throw new Error("down");
      return { workflow_id: "wf", env_pointers: [], versions: main };
    });
    // The feed's own list asks without failing first: only the card's question is the one that fails.
    vi.mocked(api.listVersions).mockResolvedValueOnce({ workflow_id: "wf", env_pointers: [], versions: main });
    await open();
    expect(await screen.findByText("Couldn't load what this merge changed. Reopen to retry.")).toBeInTheDocument();

    down = false;
    const details = screen.getByRole("button", { name: "Details" });
    await userEvent.click(details);
    await userEvent.click(details);
    expect(await screen.findByText("1 change — main v1 → main v2")).toBeInTheDocument();
  });

  it("turns from what the branch proposed to what the merge changed once it is merged", async () => {
    const approved = { ...approvedDetail, approval_current: true, approval_stale_reason: null };
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [{ ...review, status: "approved" }] });
    vi.mocked(api.getReview).mockResolvedValue(approved);
    const feed = (refreshKey: number) => (
      <ActivityFeed workflowId="wf" branch="main" refreshKey={refreshKey} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />
    );
    const { rerender } = render(feed(0));
    await vi.waitFor(() => expect(api.getVersionDiff).toHaveBeenCalled());
    expect(says()).toBeNull();

    mergedInto("v-3");
    rerender(feed(1));
    await vi.waitFor(() => expect(says()).toBeInTheDocument());
    await vi.waitFor(() =>
      expect(api.getVersionDiff).toHaveBeenLastCalledWith("wf", 2, 3, expect.objectContaining({ fromVersionId: "v-2", toVersionId: "v-3" })),
    );
  });
});

describe("ActivityFeed's newest version", () => {
  it("has a button that opens it in the editor, and no older one has", async () => {
    const version = (n: number, tags: string[]) => ({ id: `v-${n}`, version_number: n, workflow_json: {}, tags, parent_id: null, branch_name: "main" });
    vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf", env_pointers: [], versions: [version(2, ["latest"]), version(1, [])] } as never);
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    render(<ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />);

    const button = await screen.findByRole("link", { name: "Open in the editor" });
    expect(button).toHaveAttribute("href", "/workflows/wf/edit");
    expect(button).toHaveAttribute("data-variant", "secondary");
    expect(screen.getByRole("link", { name: "Open v2 in the editor" })).toContainElement(button);
    expect(screen.getByRole("link", { name: "Edit from v1" })).toBeInTheDocument();
  });
});

describe("ActivityFeed on a branch", () => {
  const forkPoint = {
    id: "v-main",
    version_number: 3,
    workflow_json: {},
    tags: [],
    parent_id: null,
    branch_name: "main",
    is_fork_point: true,
    fork_source_branch: "main",
  };
  const open = async (versions: unknown[], up_to_date = false) => {
    vi.mocked(api.listVersions).mockResolvedValue({ workflow_id: "wf", env_pointers: [], versions, up_to_date } as never);
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    vi.mocked(api.listBranches).mockResolvedValue({ workflow_id: "wf", branches: [] } as never);
    render(<ActivityFeed workflowId="wf" branch="my lane" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />);
    await screen.findByText("main v3");
  };

  it("without a version of its own offers one way in: a button that opens the branch in the editor", async () => {
    await open([forkPoint]);
    const [button, ...others] = screen.getAllByRole("link");
    expect(others).toEqual([]);
    expect(button).toHaveAccessibleName("Open in the editor");
    expect(button).toHaveAttribute("href", "/workflows/wf/edit?branch=my%20lane");
    expect(button).toHaveAttribute("data-variant", "ai");
    expect(screen.getByText(/^"my lane" starts/)).toHaveTextContent(
      '"my lane" starts from main v3. What you change here stays on this branch until you merge it.',
    );
  });

  const offers = () => ["New review", "Merge into main"].map((name) => (screen.getByRole("button", { name }) as HTMLButtonElement).disabled);

  it.each([
    ["with nothing saved on it", [forkPoint], true, 'No changes on "my lane" yet — save one to review or merge it.'],
    [
      "whose versions are all in main",
      [{ ...laneVersions.versions[0], branch_name: "my lane" }, forkPoint],
      true,
      'main has everything on "my lane" — save a change to review or merge it again.',
    ],
  ])("%s offers no review and no merge, and says why", async (_, versions, upToDate, why) => {
    await open(versions, upToDate);
    expect(offers()).toEqual([true, true]);
    expect(screen.getByText(why)).toBeInTheDocument();
  });

  it("with a change main lacks offers both", async () => {
    await open([{ ...laneVersions.versions[0], branch_name: "my lane" }, forkPoint]);
    expect(offers()).toEqual([false, false]);
  });

  it("makes the review on Enter in its title, once it has one", async () => {
    vi.mocked(api.createReview).mockResolvedValue(review);
    await open([{ ...laneVersions.versions[0], branch_name: "my lane" }, forkPoint]);
    await userEvent.click(screen.getByRole("button", { name: "New review" }));
    await userEvent.keyboard("{Enter}");
    expect(api.createReview).not.toHaveBeenCalled();

    await userEvent.keyboard("Fewer stories{Enter}");
    expect(api.createReview).toHaveBeenCalledExactlyOnceWith("wf", expect.objectContaining({ source_branch: "my lane", title: "Fewer stories" }));
    await waitFor(() => expect(screen.queryByLabelText("Title")).not.toBeInTheDocument());
  });

  it("with a version of its own opens that one, so where it started has no button", async () => {
    await open([{ ...laneVersions.versions[0], branch_name: "my lane" }, forkPoint]);
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("aria-label") ?? link.textContent)).toEqual(["Open v1 in the editor", "Open in the editor"]);
    expect(screen.getByRole("link", { name: "Open in the editor" })).toHaveAttribute("href", "/workflows/wf/edit?branch=my%20lane");
    expect(screen.getByText(/^"my lane" starts/)).toHaveTextContent(/^"my lane" starts from main v3\.$/);
  });
});

describe("ActivityFeed promote menu", () => {
  const env = (id: string, name: string, is_prod = false): environments.EnvironmentSummary => ({
    id,
    name,
    is_prod,
    slots: [],
    pointer_count: 0,
    trigger_count: 0,
  });
  const production = env("env-production", "production", true);
  const staging = env("env-staging", "staging");
  const uat = env("env-uat", "uat");

  beforeEach(() => {
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions);
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    vi.mocked(api.listBranches).mockResolvedValue({ workflow_id: "wf", branches: [] });
  });

  it("offers no environment to promote to while the list can't load, says so, and lists them once Retry loads them — production and uat main-only off main", async () => {
    vi.mocked(environments.listEnvironments)
      .mockRejectedValueOnce(new Error("environments are down"))
      .mockResolvedValue({ environments: [production, staging, uat] });
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: /^Promote v\d+$/ }));

    expect(await screen.findByText("Couldn't load environments, so there's nothing to promote to yet.")).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: /Promote to/ })).toHaveLength(0);
    await user.tab();
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("button", { name: /Promote to staging/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Promote to production/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Promote to uat/ })).toBeDisabled();
    expect(screen.queryByText(/Couldn't load environments/)).not.toBeInTheDocument();
  });

  it("keeps a keyboard Retry in place reading Retrying… while it runs, says so again when it fails the same way, then hands focus to what it loaded", async () => {
    const again = Promise.withResolvers<{ environments: environments.EnvironmentSummary[] }>();
    const last = Promise.withResolvers<{ environments: environments.EnvironmentSummary[] }>();
    vi.mocked(environments.listEnvironments)
      .mockRejectedValueOnce(new Error("environments are down"))
      .mockReturnValueOnce(again.promise)
      .mockReturnValueOnce(last.promise);
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />);
    const menu = await screen.findByRole("button", { name: /^Promote v\d+$/ });
    act(() => menu.focus());
    await user.keyboard("{Enter}");
    await screen.findByRole("alert");
    await user.tab();
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await act(async () => again.reject(new Error("environments are down")));
    expect(added).toEqual(["Couldn't load environments, so there's nothing to promote to yet."]);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve({ environments: [staging] }));
    const staged = screen.getByRole("button", { name: /Promote to staging/ });
    expect(staged.parentElement).toHaveFocus();
    await user.tab();
    expect(staged).toHaveFocus();
  });

  it.each([
    ["holds focus", null, "Retry"],
    ["holds focus, having failed again", () => Promise.reject(new Error("environments are down")), "Retry"],
    ["runs", () => new Promise<never>(() => {}), "Retrying…"],
  ])("hands focus back to its Promote button, never to the page, when Escape closes the menu while its Retry %s", async (_case, retried, retry) => {
    vi.mocked(environments.listEnvironments).mockRejectedValueOnce(new Error("environments are down"));
    if (retried) vi.mocked(environments.listEnvironments).mockImplementationOnce(retried);
    function Page({ children }: { children: ReactNode }) {
      const page = useRef<HTMLElement>(null);
      useKeepFocus(page);
      return (
        <main ref={page} aria-label="Overview">
          {children}
        </main>
      );
    }
    const user = userEvent.setup();
    render(
      <Page>
        <ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />
      </Page>,
    );
    const menu = await screen.findByRole("button", { name: /^Promote v\d+$/ });
    act(() => menu.focus());
    await user.keyboard("{Enter}");
    await screen.findByRole("alert");
    await user.tab();
    if (retried) await user.keyboard("{Enter}");
    await vi.waitFor(() => expect(screen.getByRole("button", { name: retry })).toHaveFocus());

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument();
    expect(menu).toHaveFocus();
    await new Promise((settle) => setTimeout(settle, 0));
    expect(menu).toHaveFocus();
  });

  it("hands focus back to its Promote button when Escape closes the menu from an environment in it", async () => {
    vi.mocked(environments.listEnvironments).mockResolvedValue({ environments: [staging] });
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />);
    const menu = await screen.findByRole("button", { name: /^Promote v\d+$/ });
    act(() => menu.focus());
    await user.keyboard("{Enter}");
    await user.tab();
    expect(await screen.findByRole("button", { name: /Promote to staging/ })).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("button", { name: /Promote to staging/ })).not.toBeInTheDocument();
    expect(menu).toHaveFocus();
  });

  it("hands focus back to the version's Promote menu once a promote confirmed by keyboard lands, the entry that opened it gone", async () => {
    vi.mocked(environments.listEnvironments).mockResolvedValue({ environments: [staging] });
    vi.mocked(api.promoteToEnvironment).mockResolvedValue({
      status: "promoted",
      workflow_id: "wf",
      environment: "staging",
      version_id: "v-lane",
      version_number: 1,
      previous_version_number: null,
    });
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} />);
    const menu = await screen.findByRole("button", { name: /^Promote v\d+$/ });
    act(() => menu.focus());
    await user.keyboard("{Enter}");
    act(() => screen.getByRole("button", { name: /Promote to staging/ }).focus());

    await user.keyboard("{Enter}");
    expect(within(screen.getByRole("dialog", { name: "Promote v1 to staging" })).getByRole("button", { name: "Promote to staging" })).toHaveFocus();
    await user.keyboard("{Enter}");

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(menu).toHaveFocus());
  });

  it("promotes to the environment it lists by its id", async () => {
    vi.mocked(environments.listEnvironments).mockResolvedValue({ environments: [staging] });
    vi.mocked(api.promoteToEnvironment).mockResolvedValue({
      status: "promoted",
      workflow_id: "wf",
      environment: "staging",
      version_id: "v-lane",
      version_number: 1,
      previous_version_number: null,
    });
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: /^Promote v\d+$/ }));
    await user.click(await screen.findByRole("button", { name: /Promote to staging/ }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Promote to staging" }));

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.promoteToEnvironment).toHaveBeenCalledWith("wf", { environment_id: "env-staging" }, "v-lane", []);
  });

  it("lists the environments of the workflow's own workspace, not the active one", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValue({ org_id: "org-b" } as never);
    vi.mocked(environments.listEnvironments).mockResolvedValue({ environments: [staging] });
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: /^Promote v\d+$/ }));

    expect(await screen.findByRole("button", { name: /Promote to staging/ })).toBeEnabled();
    expect(api.getWorkflow).toHaveBeenCalledWith("wf");
    expect(vi.mocked(environments.listEnvironments).mock.calls).toEqual([["org-b"]]);
  });

  it("promotes a workflow made before workspaces by the environment's name", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValue({ org_id: null } as never);
    vi.mocked(environments.listEnvironments).mockResolvedValue({ environments: [staging] });
    vi.mocked(api.promoteToEnvironment).mockResolvedValue({
      status: "promoted",
      workflow_id: "wf",
      environment: "staging",
      version_id: "v-lane",
      version_number: 1,
      previous_version_number: null,
    });
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: /^Promote v\d+$/ }));
    await user.click(await screen.findByRole("button", { name: /Promote to staging/ }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Promote to staging" }));

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.promoteToEnvironment).toHaveBeenCalledWith("wf", { environment: "staging" }, "v-lane", []);
  });

  const askTwice = async () => {
    const early = Promise.withResolvers<{ environments: environments.EnvironmentSummary[] }>();
    const latest = Promise.withResolvers<{ environments: environments.EnvironmentSummary[] }>();
    vi.mocked(environments.listEnvironments).mockReturnValueOnce(early.promise).mockReturnValueOnce(latest.promise);
    const feed = (refreshKey: number) => (
      <ActivityFeed workflowId="wf" branch="lane" refreshKey={refreshKey} onChanged={vi.fn()} onMerged={vi.fn()} />
    );
    const user = userEvent.setup();
    const { rerender } = render(feed(0));
    await user.click(await screen.findByRole("button", { name: /^Promote v\d+$/ }));
    await vi.waitFor(() => expect(environments.listEnvironments).toHaveBeenCalledTimes(1));
    rerender(feed(1));
    await vi.waitFor(() => expect(environments.listEnvironments).toHaveBeenCalledTimes(2));
    return { early, latest };
  };

  it("lists the environments of its latest ask when an earlier ask answers after it", async () => {
    const { early, latest } = await askTwice();

    await act(async () => latest.resolve({ environments: [staging, uat] }));
    await act(async () => early.resolve({ environments: [staging] }));

    expect(screen.getByRole("button", { name: /Promote to staging/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Promote to uat/ })).toBeInTheDocument();
  });

  it("says nothing failed when an earlier ask fails while its latest is still on its way", async () => {
    const { early, latest } = await askTwice();

    await act(async () => early.reject(new Error("environments are down")));
    expect(screen.getByText("Loading environments…")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load environments/)).not.toBeInTheDocument();
    await act(async () => latest.resolve({ environments: [staging] }));

    expect(screen.getByRole("button", { name: /Promote to staging/ })).toBeInTheDocument();
  });

  it("drops an environment the workspace no longer has from the menu once promoting to it answers 404", async () => {
    vi.mocked(environments.listEnvironments)
      .mockResolvedValueOnce({ environments: [production, staging] })
      .mockResolvedValue({ environments: [production] });
    vi.mocked(api.promoteToEnvironment).mockRejectedValue(new api.ApiError("Environment not found", 404));
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: /^Promote v\d+$/ }));
    await user.click(await screen.findByRole("button", { name: /Promote to staging/ }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Promote to staging" }));

    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(toast.error).toHaveBeenCalledWith("Couldn't promote to staging", "Environment not found");
    expect(onChanged).toHaveBeenCalled();
    await vi.waitFor(() => expect(environments.listEnvironments).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole("button", { name: /^Promote v\d+$/ }));
    expect(await screen.findByRole("button", { name: /Promote to production/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Promote to staging/ })).not.toBeInTheDocument();
  });
});

describe("ActivityFeed merge into main", () => {
  it("says the branch is deleted after the merge, and confirms it when it was", async () => {
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf",
      env_pointers: [],
      versions: [
        { id: "v-lane", version_number: 1, workflow_json: {}, tags: ["latest"], parent_id: "v-main", branch_name: "lane" },
      ],
    });
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    vi.mocked(api.listBranches).mockResolvedValue({ workflow_id: "wf", branches: [] });
    vi.mocked(api.mergeBranch).mockResolvedValue({
      status: "merged",
      merged_version_id: "v-merged",
      cleaned_up: { branch_deleted: "lane" },
    });
    const onMerged = vi.fn();
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={onMerged} />);

    await user.click(await ready("Merge into main"));
    expect(await screen.findByRole("dialog")).toHaveTextContent('After the merge, "lane" is deleted along with its reviews');
    await user.click(screen.getByRole("button", { name: "Merge" }));

    await vi.waitFor(() => expect(onMerged).toHaveBeenCalledWith("main"));
    expect(toast.success).toHaveBeenCalledWith("Branch merged", '"lane" merged into "main" and was deleted');
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("says what the service flagged about the document it merged", async () => {
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions as never);
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    vi.mocked(api.listBranches).mockResolvedValue({ workflow_id: "wf", branches: [] });
    const flagged = { code: "trigger_type_unverified", message: "Its trigger type could not be checked.", node_id: "start" };
    vi.mocked(api.mergeBranch).mockResolvedValue({ status: "merged", merged_version_id: "v-merged", warnings: [flagged] });
    const onMerged = vi.fn();
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={onMerged} />);

    await user.click(await ready("Merge into main"));
    await user.click(await screen.findByRole("button", { name: "Merge" }));

    await vi.waitFor(() => expect(onMerged).toHaveBeenCalledWith("main"));
    expect(toast.warning).toHaveBeenCalledWith("Merged, with a warning", flagged.message);
  });
});

describe("ActivityFeed offers a branch's merge once it knows what it merges", () => {
  const branches = (is_protected: boolean) => ({ workflow_id: "wf", branches: [{ id: "b-lane", name: "lane", is_default: false, is_protected }] });
  const later = <T,>() => {
    let [resolve, reject] = [(_: T) => {}, (_: Error) => {}];
    const answer = new Promise<T>((yes, no) => ([resolve, reject] = [yes, no]));
    return { answer, resolve: (value: T) => act(async () => resolve(value)), reject: () => act(async () => reject(new Error("Service unavailable"))) };
  };
  const feed = (refreshKey = 0, branch = "lane") => (
    <ActivityFeed workflowId="wf" branch={branch} refreshKey={refreshKey} onChanged={vi.fn()} onMerged={vi.fn()} />
  );
  const merge = () => screen.getByRole("button", { name: "Merge into main" });
  const review = () => screen.getByRole("button", { name: "New review" });
  const RULE = 'After the merge, "lane" is deleted along with its reviews, unless it is protected or a review of it into "main" is still under way. Such a review is marked merged.';

  beforeEach(() => {
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions);
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    vi.mocked(api.listBranches).mockResolvedValue(branches(true));
    vi.mocked(api.mergeBranch).mockReset().mockResolvedValue({ status: "merged", merged_version_id: "v-merged" });
  });

  it.each([
    ["the versions are", ["versions"]],
    ["when it was branched is", ["branches"]],
    ["both are", ["branches", "versions"]],
  ])("not while %s still on the way, saying so; the press right after names what it showed", async (_, slow) => {
    const [versions, list] = [later<typeof laneVersions>(), later<ReturnType<typeof branches>>()];
    if (slow.includes("versions")) vi.mocked(api.listVersions).mockReturnValue(versions.answer);
    if (slow.includes("branches")) vi.mocked(api.listBranches).mockReturnValue(list.answer);
    render(feed());
    await act(async () => {});
    for (const what of slow) {
      expect(merge()).toBeDisabled();
      expect(review()).toBeDisabled();
      expect(screen.getByText('Loading "lane"…')).toBeInTheDocument();
      await (what === "versions" ? versions.resolve(laneVersions) : list.resolve(branches(true)));
    }

    expect(screen.queryByText('Loading "lane"…')).not.toBeInTheDocument();
    fireEvent.click(merge());
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(RULE);
    fireEvent.click(within(dialog).getByRole("button", { name: "Merge" }));
    expect(api.mergeBranch).toHaveBeenCalledExactlyOnceWith("wf", "lane", "main", { source: "v-lane" });
    await act(async () => {});
  });

  it("not after a failed load, saying why, until its Retry has loaded it", async () => {
    vi.mocked(api.listVersions).mockRejectedValueOnce(new Error("Service unavailable"));
    const user = userEvent.setup();
    render(feed());

    expect(await screen.findByRole("alert")).toHaveTextContent('Couldn\'t load "lane", so you can\'t review or merge it yet: Service unavailable');
    expect(merge()).toBeDisabled();
    expect(review()).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(await ready("Merge into main")).toBeInTheDocument();
    expect(review()).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("though when it was branched couldn't be read, which a merge doesn't rely on", async () => {
    vi.mocked(api.listBranches).mockRejectedValueOnce(new Error("down"));
    render(feed());

    expect(await ready("Merge into main")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["protected", "it no longer is", true],
    ["not protected", "it is", false],
  ])("a branch that was %s when the page loaded, saying only what still holds once %s", async (_, __, was) => {
    vi.mocked(api.listBranches).mockResolvedValue(branches(was));
    const { rerender } = render(feed());
    await ready("Merge into main");
    const list = later<ReturnType<typeof branches>>();
    vi.mocked(api.listBranches).mockReturnValue(list.answer);
    rerender(feed(1));

    fireEvent.click(merge());
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(RULE);
    expect(dialog).not.toHaveTextContent("so it is kept");
    await list.resolve(branches(!was));
    expect(dialog).toHaveTextContent(RULE);
  });

  it.each([
    ["arrives", (left: ReturnType<typeof later<typeof laneVersions>>) => left.resolve(laneVersions)],
    ["fails", (left: ReturnType<typeof later<typeof laneVersions>>) => left.reject()],
  ])("by the branch on the page, whatever of the one before it %s late", async (_, ends) => {
    const left = later<typeof laneVersions>();
    vi.mocked(api.listVersions).mockReturnValueOnce(left.answer);
    const { rerender } = render(feed());
    vi.mocked(api.listVersions).mockResolvedValue({ ...laneVersions, versions: [{ ...laneVersions.versions[0], id: "v-other", branch_name: "other" }] });
    rerender(feed(0, "other"));
    await ready("Merge into main");
    await ends(left);

    fireEvent.click(merge());
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Merge" }));
    expect(api.mergeBranch).toHaveBeenCalledExactlyOnceWith("wf", "other", "main", { source: "v-other" });
    await act(async () => {});
  });

  it("not after a refresh that failed, whose versions may be old, until one works again", async () => {
    const { rerender } = render(feed());
    await ready("Merge into main");
    vi.mocked(api.listVersions).mockRejectedValueOnce(new Error("Service unavailable"));
    rerender(feed(1));

    expect(await screen.findByRole("alert")).toHaveTextContent('Couldn\'t load what\'s new on "lane", so you can\'t merge it yet: Service unavailable');
    expect(merge()).toBeDisabled();
    expect(screen.getByRole("button", { name: /^Promote v\d+$/ })).toBeInTheDocument();
    rerender(feed(2));
    expect(await ready("Merge into main")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("ActivityFeed merge warnings", () => {
  const flagged = { code: "trigger_type_unverified", message: "Its trigger type could not be checked.", node_id: "start" };
  const conflict: api.ConflictInfo = {
    node_id: "announce",
    node_name: "Announce",
    kind: "field",
    field_path: "parameters.texts",
    source_value: ["lane"],
    target_value: ["main"],
    ancestor_value: ["base"],
  };
  const onLane = () => {
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions);
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    vi.mocked(api.listBranches).mockResolvedValue({ workflow_id: "wf", branches: [] });
  };
  const resolveConflict = async (user: ReturnType<typeof userEvent.setup>) => {
    expect(await screen.findByText("Resolve merge conflicts")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /Use theirs/ }));
    await user.click(screen.getByRole("button", { name: /Complete merge/ }));
  };

  it("says what the service flagged about a review it merged", async () => {
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, approval_current: true, approval_stale_reason: null });
    vi.mocked(api.mergeReview).mockResolvedValue({ status: "merged", merged_version_id: "v-merged", warnings: [flagged] });
    const user = userEvent.setup();
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    await user.click(await screen.findByRole("button", { name: "Merge" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Merge" }));

    await vi.waitFor(() => expect(toast.warning).toHaveBeenCalledWith("Merged, with a warning", flagged.message));
  });

  it("says what the service flagged about a branch it updated", async () => {
    onLane();
    vi.mocked(api.mergeBranch).mockRejectedValue(
      new api.ApiError("Branch 'main' is protected, so conflicts can't be resolved while merging into it.", 409, "protected_merge_conflicts"),
    );
    vi.mocked(api.updateBranch).mockResolvedValue({ status: "merged", merged_version_id: "v-lane-2", warnings: [flagged] });
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />);

    await user.click(await ready("Merge into main"));
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(await screen.findByRole("button", { name: "Update lane from main" }));

    await vi.waitFor(() => expect(toast.warning).toHaveBeenCalledWith("Updated, with a warning", flagged.message));
  });

  it("says what the service flagged about a merge whose conflicts were resolved", async () => {
    onLane();
    vi.mocked(api.mergeBranch)
      .mockResolvedValueOnce({ status: "conflicts", conflicts: [conflict] })
      .mockResolvedValueOnce({ status: "merged", merged_version_id: "v-merged", warnings: [flagged] });
    const onMerged = vi.fn();
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={onMerged} />);

    await user.click(await ready("Merge into main"));
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await resolveConflict(user);

    await vi.waitFor(() => expect(onMerged).toHaveBeenCalledWith("main"));
    expect(toast.warning).toHaveBeenCalledWith("Merged, with a warning", flagged.message);
  });

  it("calls the flagged result of an update whose conflicts were resolved an update", async () => {
    onLane();
    vi.mocked(api.mergeBranch).mockRejectedValue(
      new api.ApiError("Branch 'main' is protected, so conflicts can't be resolved while merging into it.", 409, "protected_merge_conflicts"),
    );
    vi.mocked(api.updateBranch)
      .mockResolvedValueOnce({ status: "conflicts", conflicts: [conflict] })
      .mockResolvedValueOnce({ status: "merged", merged_version_id: "v-lane-2", warnings: [flagged] });
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} />);

    await user.click(await ready("Merge into main"));
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(await screen.findByRole("button", { name: "Update lane from main" }));
    await resolveConflict(user);

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(toast.warning).toHaveBeenCalledWith("Updated, with a warning", flagged.message);
    expect(toast.warning).not.toHaveBeenCalledWith("Merged, with a warning", expect.anything());
  });
});

describe("ActivityFeed merges what it showed", () => {
  const moved = new api.ApiError("'lane' has changed since you loaded it", 409, "review_moved");
  const conflict: api.ConflictInfo = {
    node_id: "announce",
    node_name: "Announce",
    kind: "field",
    field_path: "parameters.texts",
    source_value: ["lane"],
    target_value: ["main"],
    ancestor_value: ["base"],
  };
  const conflicts = { status: "conflicts" as const, conflicts: [conflict], source_version_id: "s-9", target_version_id: "t-9" };
  const theirs = [{ node_id: "announce", field_path: "parameters.texts", choice: "source" }];
  const compared = { source: "s-9", target: "t-9" };
  const refused = new api.ApiError("protected", 409, "protected_merge_conflicts");

  function show(branch: string) {
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions);
    vi.mocked(api.listBranches).mockResolvedValue({ workflow_id: "wf", branches: [] });
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, approval_current: true, approval_stale_reason: null });
    if (branch === "lane") vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    const onChanged = vi.fn();
    render(
      <ActivityFeed workflowId="wf" branch={branch} refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} initialReviewId={branch === "lane" ? null : "r1"} />,
    );
    return { onChanged, user: userEvent.setup() };
  }
  const press = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(await ready(name));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Merge" }));
  };
  const complete = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole("radio", { name: /Use theirs/ }));
    await user.click(screen.getByRole("button", { name: /Complete merge/ }));
  };

  it("a review's merge sends the versions on its card, then the ones its conflicts were read from", async () => {
    vi.mocked(api.mergeReview).mockResolvedValueOnce(conflicts).mockResolvedValueOnce({ status: "merged" });
    const { user } = show("main");
    await press(user, "Merge");
    await complete(user);

    await vi.waitFor(() => expect(api.mergeReview).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.mergeReview).mock.calls).toEqual([
      ["wf", "r1", { source: approvedDetail.source_head_version_id, target: approvedDetail.target_head_version_id }],
      ["wf", "r1", compared, theirs],
    ]);
  });

  it("shows a deletion's conflict with the step the answer says it leaves alone", async () => {
    const deletion = { ...conflict, node_id: "check", node_name: "Check", kind: "edit_delete" as const, field_path: null, deleted_on: "source" as const };
    const mail = { node_id: "mail", node_name: "Tell Maya", from: ["check"], unless_picked: [] };
    vi.mocked(api.mergeReview).mockResolvedValueOnce({ ...conflicts, conflicts: [deletion], steps_left_alone: [mail] });
    const { user } = show("main");
    await press(user, "Merge");
    expect(await screen.findByRole("radio", { name: /Accept the deletion/ })).toHaveTextContent('"Tell Maya" then has nothing before it and runs on every start.');
  });

  it("a branch's merge sends its newest version on the page, then the ones its conflicts were read from", async () => {
    vi.mocked(api.mergeBranch).mockResolvedValueOnce(conflicts).mockResolvedValueOnce({ status: "merged" });
    const { user } = show("lane");
    await press(user, "Merge into main");
    await complete(user);

    await vi.waitFor(() => expect(api.mergeBranch).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.mergeBranch).mock.calls).toEqual([
      ["wf", "lane", "main", { source: laneVersions.versions[0].id }],
      ["wf", "lane", "main", compared, theirs],
    ]);
  });

  it("an update's picks are sent with the versions they were made on", async () => {
    vi.mocked(api.mergeBranch).mockRejectedValue(refused);
    vi.mocked(api.updateBranch).mockResolvedValueOnce(conflicts).mockResolvedValueOnce({ status: "merged" });
    const { user } = show("lane");
    await press(user, "Merge into main");
    await user.click(await screen.findByRole("button", { name: "Update lane from main" }));
    await complete(user);

    await vi.waitFor(() => expect(api.updateBranch).toHaveBeenLastCalledWith("wf", "lane", "main", compared, theirs));
  });

  it("offers a review's merge only once its card shows the versions it would merge", async () => {
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [{ ...review, status: "approved" }] });
    vi.mocked(api.getReview).mockReturnValue(new Promise(() => {}));
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );
    expect(await screen.findByRole("button", { name: "Merge" })).toBeDisabled();
  });

  it.each([
    ["a review", "main", "Merge", api.mergeReview],
    ["a branch", "lane", "Merge into main", api.mergeBranch],
  ])("reloads the page when what %s merges has moved, and says so", async (_, branch, button, merge) => {
    vi.mocked(merge).mockRejectedValue(moved);
    const { user, onChanged } = show(branch);
    await press(user, button);

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(await screen.findByText(/has changed since you loaded it/)).toBeInTheDocument();
  });

  it("closes the resolver when a branch moves under it: its picks were made on other versions", async () => {
    vi.mocked(api.mergeReview).mockResolvedValueOnce(conflicts).mockRejectedValueOnce(moved);
    const { user, onChanged } = show("main");
    await press(user, "Merge");
    await complete(user);

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("Resolve merge conflicts")).not.toBeInTheDocument());
    expect(await screen.findByText(/has changed since you loaded it/)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith("Couldn't merge", moved.message);
  });
});

describe("ActivityFeed tests what it showed", () => {
  const press = async (user: ReturnType<typeof userEvent.setup>) => {
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Test this branch" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Test this branch" }));
    await user.click(await screen.findByRole("button", { name: "Run test" }));
  };
  const show = () => {
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions);
    const [onChanged, onTested] = [vi.fn(), vi.fn()];
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={onChanged} onTested={onTested} onMerged={vi.fn()} initialReviewId="r1" />,
    );
    return { onChanged, onTested, user: userEvent.setup() };
  };

  it("tells the page around it once a test has its result, not when it is refused", async () => {
    vi.mocked(api.getReview).mockResolvedValue(approvedDetail);
    vi.mocked(api.testReviewBranch).mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce({ ...failing, source_version_id: "v-lane-2" });
    const { onTested, user } = show();
    await press(user);
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onTested).not.toHaveBeenCalled();

    await press(user);
    await vi.waitFor(() => expect(onTested).toHaveBeenCalledOnce());
  });

  it("sends the versions on its card, and once a branch has changed says so and reloads, until the next press", async () => {
    const reason = "'lane' has changed since you loaded this review — look over the new changes, then test again";
    vi.mocked(api.getReview).mockResolvedValue(approvedDetail);
    vi.mocked(api.testReviewBranch).mockRejectedValueOnce(new api.ApiError(reason, 409, "review_moved")).mockReturnValueOnce(new Promise(() => {}));
    const { onChanged, user } = show();
    await press(user);

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(vi.mocked(api.testReviewBranch).mock.calls).toEqual([["wf", "r1", { source: "v-lane-2", target: "v-main" }, {}]]);
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith("Couldn't test this branch", reason);

    await press(user);
    expect(screen.queryByText(reason)).not.toBeInTheDocument();
  });

  it("offers no test while the review can't load", async () => {
    vi.mocked(api.getReview).mockRejectedValue(new Error("down"));
    show();

    await screen.findByText(/so you can't test it, approve it or request changes yet/);
    expect(screen.getByRole("button", { name: "Test this branch" })).toBeDisabled();
  });

  it("no longer shows a result as this version's once a colleague's change is on the card", async () => {
    const tested = { ...failing, verdict: "green" as const, head: failing.base, source_version_id: "v-lane-2" };
    vi.mocked(api.getReview)
      .mockResolvedValueOnce(approvedDetail)
      .mockResolvedValue({ ...approvedDetail, source_head_version_id: "v-theirs", last_test: tested, last_test_current: false });
    vi.mocked(api.testReviewBranch).mockResolvedValue(tested);
    const { user } = show();
    await press(user);

    expect(await screen.findByTestId("test-standing")).toHaveTextContent("tested earlier versions");
    expect(screen.getByTestId("test-verdict")).toHaveStyle({ color: "var(--orchestr-ink-muted)" });
  });
});

describe("ActivityFeed keeps the versions a person read", () => {
  const read = { ...approvedDetail, status: "open", target_protected: false, approval_stale_reason: null };
  const theirs = { ...read, source_head_version_id: "v-theirs" };
  const LINE = "'lane' has changed since you loaded this review.";
  const feed = (refreshKey = 0) => (
    <ActivityFeed workflowId="wf" branch="main" refreshKey={refreshKey} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />
  );
  const back = () => act(() => void window.dispatchEvent(new Event("focus")));
  const changes = () => screen.getByRole("group", { name: "Changes" });
  const shownDiffs = () => vi.mocked(api.getVersionDiff).mock.calls.map(([, , , ids]) => [ids?.fromVersionId, ids?.toVersionId]);
  const open = async (detail: api.ReviewDetail = read) => {
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions);
    vi.mocked(api.getReview).mockResolvedValue(detail);
    const { rerender } = render(feed());
    await vi.waitFor(() => expect(shownDiffs()).toEqual([["v-main", "v-lane-2"]]));
    await waitFor(() => expect(within(changes()).queryByLabelText(/loading/i)).not.toBeInTheDocument());
    return { user: userEvent.setup(), refresh: () => rerender(feed(1)) };
  };

  it("says a branch has changed once the person is back on the tab, and an approval still names the version they read, until the refusal loads the newer one", async () => {
    const reason = "'lane' has changed since you loaded this review — look over the new changes, then approve again";
    vi.mocked(api.approveReview).mockRejectedValue(new api.ApiError(reason, 409, "review_moved"));
    const { user } = await open();
    vi.mocked(api.getReview).mockResolvedValue(theirs);
    back();

    expect(await screen.findByText(LINE)).toBeInTheDocument();
    expect(shownDiffs()).toEqual([["v-main", "v-lane-2"]]);
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(api.approveReview).toHaveBeenLastCalledWith("wf", "r1", "approved", undefined, "v-lane-2");

    await vi.waitFor(() => expect(shownDiffs()).toEqual([["v-main", "v-lane-2"], ["v-main", "v-theirs"]]));
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  });

  it("loads the newer changes when asked by keyboard, moves the focus to them, and names them from then on", async () => {
    vi.mocked(api.approveReview).mockResolvedValue({ review_status: "approved" } as never);
    const { user } = await open();
    vi.mocked(api.getReview).mockResolvedValue(theirs);
    back();
    (await screen.findByRole("button", { name: "Show the changes" })).focus();
    await user.keyboard("{Enter}");

    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
    expect(changes()).toHaveFocus();
    await vi.waitFor(() => expect(shownDiffs()).toEqual([["v-main", "v-lane-2"], ["v-main", "v-theirs"]]));
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(api.approveReview).toHaveBeenLastCalledWith("wf", "r1", "approved", undefined, "v-theirs");
  });

  it("refreshes the rest and leaves the changes alone when nothing has moved", async () => {
    await open();
    const comment = { id: "c1", body: "Looks good", author_name: "Maya", created_at: "2026-10-08T10:00:00.000Z" };
    vi.mocked(api.getReview).mockResolvedValue({ ...read, comments: [comment] as never });
    const before = changes().innerHTML;
    back();

    expect(await screen.findByText("Looks good")).toBeInTheDocument();
    expect(changes().innerHTML).toBe(before);
    expect(shownDiffs()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Show the changes" })).not.toBeInTheDocument();
  });

  it("keeps the card as it was when it can't be read again", async () => {
    await open();
    vi.mocked(api.getReview).mockRejectedValue(new Error("offline"));
    back();
    await vi.waitFor(() => expect(api.getReview).toHaveBeenCalledTimes(2));
    await act(async () => void (await vi.mocked(api.getReview).mock.results[1].value.catch(() => undefined)));

    expect(screen.queryByText(/Couldn't load this review/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it.each([
    ["the target", { target_head_version_id: "v-main-2" }, "'main' has changed since you loaded this review."],
    ["both", { source_head_version_id: "v-theirs", target_head_version_id: "v-main-2" }, "'lane' and 'main' have changed since you loaded this review."],
  ])("names what moved when the page's own refresh finds %s moved", async (_, heads, line) => {
    const { refresh } = await open();
    vi.mocked(api.getReview).mockResolvedValue({ ...read, ...heads });
    refresh();

    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(shownDiffs()).toEqual([["v-main", "v-lane-2"]]);
  });

  it("says so when the answer after a finished test finds a branch moved, and the test then counts as an earlier one", async () => {
    const tested = { ...failing, verdict: "green" as const, head: failing.base, source_version_id: "v-lane-2" };
    vi.mocked(api.testReviewBranch).mockResolvedValue(tested);
    const { user } = await open();
    vi.mocked(api.getReview).mockResolvedValue({ ...theirs, last_test: tested, last_test_current: false });
    await user.click(screen.getByRole("button", { name: "Test this branch" }));
    await user.click(screen.getByRole("button", { name: "Run test" }));

    expect(await screen.findByText(LINE)).toBeInTheDocument();
    expect(screen.getByTestId("test-standing")).toHaveTextContent("tested earlier versions");
    expect(screen.getByTestId("test-verdict")).toHaveStyle({ color: "var(--orchestr-ink-muted)" });
    expect(shownDiffs()).toEqual([["v-main", "v-lane-2"]]);
  });

  it("still shows the changes read when the newer ones leave nothing to review", async () => {
    await open();
    vi.mocked(api.getReview).mockResolvedValue({ ...theirs, up_to_date: true });
    back();

    expect(await screen.findByText(LINE)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing to review/)).not.toBeInTheDocument();
  });

  describe("takes the newer versions without the line", () => {
    const mergeable = { ...read, status: "approved", target_protected: true, approval_current: true };
    const moved = new api.ApiError("'lane' has changed since you loaded this review — look over the new changes", 409, "review_moved");
    const refused = new api.ApiError("'main' is protected", 409, "protected_merge_conflicts");
    const conflict: api.ConflictInfo = {
      node_id: "announce",
      node_name: "Announce",
      kind: "field",
      field_path: "parameters.texts",
      source_value: ["lane"],
      target_value: ["main"],
      ancestor_value: ["base"],
    };
    const conflicts = { status: "conflicts" as const, conflicts: [conflict], source_version_id: "s-9", target_version_id: "t-9" };
    type User = ReturnType<typeof userEvent.setup>;
    const click = async (user: User, name: string) => user.click(await screen.findByRole("button", { name }));
    const merge = async (user: User) => {
      await click(user, "Merge");
      await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Merge" }));
    };
    const pick = async (user: User) => {
      await user.click(await screen.findByRole("radio", { name: /Use theirs/ }));
      await click(user, "Complete merge");
    };

    it.each<[string, () => void, (user: User) => Promise<void>]>([
      ["a refused request for changes", () => vi.mocked(api.approveReview).mockRejectedValue(moved), (user) => click(user, "Request changes")],
      [
        "a refused test",
        () => vi.mocked(api.testReviewBranch).mockRejectedValue(moved),
        async (user) => {
          await click(user, "Test this branch");
          await click(user, "Run test");
        },
      ],
      ["a refused merge", () => vi.mocked(api.mergeReview).mockRejectedValue(moved), merge],
      [
        "a merge whose picks were refused",
        () => vi.mocked(api.mergeReview).mockResolvedValueOnce(conflicts).mockRejectedValueOnce(moved),
        async (user) => {
          await merge(user);
          await pick(user);
        },
      ],
      [
        "an update from the target",
        () => {
          vi.mocked(api.mergeReview).mockRejectedValue(refused);
          vi.mocked(api.updateBranch).mockResolvedValue({ status: "merged" });
        },
        async (user) => {
          await merge(user);
          await click(user, "Update lane from main");
        },
      ],
      [
        "an update landed through picks",
        () => {
          vi.mocked(api.mergeReview).mockRejectedValue(refused);
          vi.mocked(api.updateBranch).mockResolvedValueOnce(conflicts).mockResolvedValueOnce({ status: "merged" });
        },
        async (user) => {
          await merge(user);
          await click(user, "Update lane from main");
          await pick(user);
        },
      ],
    ])("after %s", async (_, answers, press) => {
      answers();
      const { user } = await open(mergeable);
      vi.mocked(api.getReview).mockResolvedValue({ ...mergeable, source_head_version_id: "v-theirs" });
      await press(user);

      await vi.waitFor(() => expect(shownDiffs()).toEqual([["v-main", "v-lane-2"], ["v-main", "v-theirs"]]));
      expect(screen.queryByRole("button", { name: "Show the changes" })).not.toBeInTheDocument();
    });
  });
});

describe("ActivityFeed protected merges", () => {
  it("says an approval from before the latest changes must be given again, and offers no merge until then", async () => {
    vi.mocked(api.getReview).mockResolvedValue(approvedDetail);
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    expect(await screen.findByText(/Approved before the latest changes to "lane"/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Merge" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
  });

  it("says an approval given before approvals covered one version must be given again", async () => {
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, approval_stale_reason: "unversioned" });
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    expect(await screen.findByText(/Approved before approvals covered one exact version/)).toBeInTheDocument();
    expect(screen.queryByText(/latest changes to lane/)).not.toBeInTheDocument();
  });

  it("keeps Approve and Request changes off until the card has the version they would record", async () => {
    let load: (d: api.ReviewDetail) => void = () => undefined;
    vi.mocked(api.getReview).mockReturnValue(new Promise((resolve) => (load = resolve)));
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    expect(await screen.findByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Request changes" })).toBeDisabled();
    load({ ...approvedDetail, status: "open", approval_stale_reason: null });
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
  });

  it("says beforehand why the viewer can't approve, and still lets them request changes", async () => {
    const why = "Your assistant or API key made part of this change, so you can’t approve it. A teammate can";
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, status: "open", approval_stale_reason: null, approval_refused: why });
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Request changes" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Approve" })).toHaveAccessibleDescription(`${why}.`);
  });

  it("offers who can't approve only Merge once somebody else's approval stands, and says why again when it is out of date", async () => {
    const why = "This review is yours, so you can’t approve it. A teammate can";
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [{ ...review, status: "approved" }] });
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, approval_current: true, approval_stale_reason: null, approval_refused: why });
    const { unmount } = render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Merge" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.queryByText(`${why}.`)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Request changes" })).toBeEnabled();
    unmount();

    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, approval_current: false, approval_stale_reason: "moved", approval_refused: why });
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toHaveAccessibleDescription(`${why}.`));
    expect(screen.queryByRole("button", { name: "Merge" })).not.toBeInTheDocument();
  });

  it("says why Approve is off when the review can't load, and turns it on once it does", async () => {
    vi.mocked(api.getReview).mockRejectedValueOnce(new Error("down")).mockResolvedValue({
      ...approvedDetail,
      status: "open",
      approval_stale_reason: null,
    });
    const user = userEvent.setup();
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    expect(
      await screen.findByText("Couldn't load this review, so you can't test it, approve it or request changes yet. Reopen to retry."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Request changes" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Details" }));
    await user.click(screen.getByRole("button", { name: "Details" }));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
  });

  it("reads a test the service says ran on other content as earlier, even when its ids match, and never as lifted", async () => {
    vi.mocked(api.getReview).mockResolvedValue({
      ...approvedDetail,
      status: "open",
      approval_stale_reason: null,
      last_test: { ...failing, source_version_id: "v-lane-2" },
      last_test_current: false,
    });
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    expect(await screen.findByTestId("test-standing")).toHaveTextContent("tested earlier versions");
    expect(screen.queryByText(/no longer blocks merging/)).not.toBeInTheDocument();
  });

  it("reads a test of the branches' current content as current, whatever version ids it ran on", async () => {
    vi.mocked(api.getReview).mockResolvedValue({
      ...approvedDetail,
      status: "open",
      approval_stale_reason: null,
      last_test: { ...failing, source_version_id: "v-lane-1" },
      last_test_current: true,
    });
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    expect(await screen.findByText("Failing")).toBeInTheDocument();
    expect(screen.queryByText(/tested earlier versions/)).not.toBeInTheDocument();
  });

  it("approves the version it showed, and reloads the review when the branch has moved since", async () => {
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, status: "open", approval_stale_reason: null });
    vi.mocked(api.approveReview).mockRejectedValue(
      new api.ApiError("'lane' has changed since you loaded this review", 409, "review_moved"),
    );
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    await user.click(await ready("Approve"));

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.approveReview).toHaveBeenCalledWith("wf", "r1", "approved", undefined, "v-lane-2");
    expect(await screen.findByText(/has changed since you loaded this review/)).toBeInTheDocument();
  });

  it.each([
    [[{ reviewer_name: "Maya", is_author: false, cleared_by_others: false, is_you: false }], "Maya asked for changes — their approval clears it."],
    [
      [
        { reviewer_name: "Maya", is_author: false, cleared_by_others: false, is_you: false },
        { reviewer_name: "Ben", is_author: false, cleared_by_others: false, is_you: false },
        { reviewer_name: "Ana", is_author: true, cleared_by_others: true, is_you: false },
      ],
      "Maya and Ben asked for changes — each clears theirs by approving.",
    ],
    [
      [{ reviewer_name: "Ana", is_author: true, cleared_by_others: true, is_you: false }],
      "Ana asked for changes on their own review — the next approval clears it.",
    ],
    [[{ reviewer_name: null, is_author: false, cleared_by_others: false, is_you: false }], "Someone asked for changes — their approval clears it."],
    [[{ reviewer_name: "Maya", is_author: false, cleared_by_others: false, is_you: true }], "You asked for changes — your approval clears it."],
    [
      [
        { reviewer_name: "Maya", is_author: false, cleared_by_others: false, is_you: false },
        { reviewer_name: "Ben", is_author: false, cleared_by_others: false, is_you: true },
      ],
      "You and Maya asked for changes — each clears theirs by approving.",
    ],
    [
      [{ reviewer_name: "Ana", is_author: true, cleared_by_others: true, is_you: true }],
      "You asked for changes on your own review — the next approval clears it.",
    ],
    [
      [{ reviewer_name: "Sam", is_author: true, cleared_by_others: false, is_you: false }],
      "Sam asked for changes — their approval clears it.",
    ],
    [
      [{ reviewer_name: "Priya", is_author: false, cleared_by_others: true, is_you: true }],
      "You asked for changes on your own work — the next approval clears it.",
    ],
    [
      [{ reviewer_name: "Priya", is_author: false, cleared_by_others: true, is_you: false }],
      "Priya asked for changes on their own work — the next approval clears it.",
    ],
    [
      [
        { reviewer_name: "Priya", is_author: false, cleared_by_others: true, is_you: false },
        { reviewer_name: "Maya", is_author: false, cleared_by_others: false, is_you: false },
      ],
      "Maya asked for changes — their approval clears it.",
    ],
  ])("says who asked for changes and what clears it, and offers no merge: %j", async (changes_requested_by, note) => {
    vi.mocked(api.getReview).mockResolvedValue({
      ...approvedDetail,
      status: "rejected",
      approval_stale_reason: null,
      changes_requested_by,
    });
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Merge" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("names nobody once no request for changes holds the review", async () => {
    vi.mocked(api.getReview).mockResolvedValue({
      ...approvedDetail,
      approval_current: true,
      approval_stale_reason: null,
      changes_requested_by: [],
    });
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    expect(await screen.findByRole("button", { name: "Merge" })).toBeInTheDocument();
    expect(screen.queryByText(/asked for changes/)).not.toBeInTheDocument();
  });

  it.each([
    ["Approve", "approved", "success", ["Review approved"]],
    ["Approve", "rejected", "info", ["Your approval is recorded", "The review still has changes requested."]],
    ["Request changes", "rejected", "success", ["Changes requested"]],
  ] as const)("%s that leaves the review %s says so", async (button, review_status, kind, said) => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.info).mockClear();
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, status: "open", approval_stale_reason: null });
    vi.mocked(api.approveReview).mockResolvedValue({ id: "a1", decision: "approved", review_status } as never);
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    await user.click(await ready(button));

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(toast[kind]).toHaveBeenCalledExactlyOnceWith(...said);
    expect(toast[kind === "info" ? "success" : "info"]).not.toHaveBeenCalled();
  });

  it("offers no update when the source is protected too, since it takes changes only through a review", async () => {
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions);
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    vi.mocked(api.listBranches).mockResolvedValue({ workflow_id: "wf", branches: [] });
    vi.mocked(api.mergeBranch).mockRejectedValue(
      new api.ApiError("'lane' is protected too, so create a branch from 'lane'", 409, "protected_merge_conflicts", {
        code: "protected_merge_conflicts",
        source_protected: true,
      }),
    );
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} />);

    await user.click(await ready("Merge into main"));
    await user.click(screen.getByRole("button", { name: "Merge" }));

    expect(await screen.findByText(/create a branch from 'lane'/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update lane from main" })).not.toBeInTheDocument();
  });

  it("retires a review's merge refusal once its update runs, so it can't sit over the resolver", async () => {
    vi.mocked(api.getReview).mockResolvedValue({ ...approvedDetail, approval_current: true, approval_stale_reason: null });
    vi.mocked(api.mergeReview).mockRejectedValue(
      new api.ApiError("Branch 'main' is protected, so conflicts can't be resolved while merging into it.", 409, "protected_merge_conflicts"),
    );
    vi.mocked(toast.error).mockReturnValue(7);
    vi.mocked(api.updateBranch).mockResolvedValue({
      status: "conflicts",
      conflicts: [
        {
          node_id: "announce",
          node_name: "Announce",
          kind: "field",
          field_path: "parameters.texts",
          source_value: ["main-moved"],
          target_value: ["lane-3"],
          ancestor_value: ["base"],
        },
      ],
    });
    const user = userEvent.setup();
    render(
      <ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId="r1" />,
    );

    await user.click(await screen.findByRole("button", { name: "Merge" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Merge" }));
    const update = await screen.findByRole("button", { name: "Update lane from main" });
    expect(document.getElementById("feed-review-r1")).toContainElement(update);
    expect(screen.queryByRole("button", { name: "Merge" })).not.toBeInTheDocument();
    await user.click(update);

    await vi.waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith(7));
    expect(await screen.findByText("Resolve merge conflicts")).toBeInTheDocument();
  });

  it("offers to update the branch from its target when a protected merge would need conflicts resolved", async () => {
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf",
      env_pointers: [],
      versions: [
        { id: "v-lane", version_number: 1, workflow_json: {}, tags: ["latest"], parent_id: "v-main", branch_name: "lane" },
      ],
    });
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    vi.mocked(api.listBranches).mockResolvedValue({ workflow_id: "wf", branches: [] });
    vi.mocked(api.mergeBranch).mockRejectedValue(
      new api.ApiError("Branch 'main' is protected, so conflicts can't be resolved while merging into it.", 409, "protected_merge_conflicts"),
    );
    vi.mocked(api.updateBranch).mockResolvedValue({ status: "merged", merged_version_id: "v-lane-2" });
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<ActivityFeed workflowId="wf" branch="lane" refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} />);

    await user.click(await ready("Merge into main"));
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(await screen.findByRole("button", { name: "Update lane from main" }));

    await vi.waitFor(() => expect(api.updateBranch).toHaveBeenCalledWith("wf", "lane", "main"));
    expect(toast.success).toHaveBeenCalledWith(
      "Branch updated",
      '"lane" has "main"\'s changes — test it again and get it approved before merging',
    );
    expect(onChanged).toHaveBeenCalled();
  });
});

describe("ActivityFeed says why a press was refused", () => {
  const reason = "Maya can no longer review here";
  const protectedMain = new api.ApiError("Branch 'main' is protected.", 409, "protected_merge_conflicts");
  const conflicts = {
    status: "conflicts" as const,
    source_version_id: "s-9",
    target_version_id: "t-9",
    conflicts: [
      { node_id: "a", node_name: "Announce", kind: "field" as const, field_path: "parameters.text", source_value: "x", target_value: "y", ancestor_value: "z" },
    ],
  };
  const approved = { ...approvedDetail, approval_current: true, approval_stale_reason: null };

  function show(branch = "main", detail: api.ReviewDetail = approved) {
    vi.mocked(api.listVersions).mockResolvedValue(laneVersions);
    vi.mocked(api.listBranches).mockResolvedValue({ workflow_id: "wf", branches: [] });
    vi.mocked(api.getReview).mockResolvedValue(detail);
    if (branch === "lane") vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [] });
    const onChanged = vi.fn();
    const id = branch === "lane" ? null : "r1";
    render(<ActivityFeed workflowId="wf" branch={branch} refreshKey={0} onChanged={onChanged} onMerged={vi.fn()} initialReviewId={id} />);
    return { onChanged, user: userEvent.setup() };
  }
  const button = ready;
  const confirmWith = async (user: ReturnType<typeof userEvent.setup>, name: string) =>
    user.click(within(await screen.findByRole("dialog")).getByRole("button", { name }));

  it.each([
    ["Approve", null, "Couldn't approve", api.approveReview, "main"],
    ["Request changes", null, "Couldn't request changes", api.approveReview, "main"],
    ["Merge", "Merge", "Couldn't merge", api.mergeReview, "main"],
    ["Close", "Close review", "Couldn't close the review", api.closeReview, "main"],
    ["Merge into main", "Merge", "Couldn't merge", api.mergeBranch, "lane"],
  ] as const)("%s: in a toast and at the top of the feed, and loads the state it was refused for", async (press, confirm, title, call, branch) => {
    const { user, onChanged } = show(branch);
    vi.mocked(call as typeof api.closeReview).mockRejectedValue(new Error(reason));
    await user.click(await button(press));
    if (confirm) await confirmWith(user, confirm);

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(title, reason));
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("takes the last refusal away when the next press starts", async () => {
    const { user } = show();
    vi.mocked(toast.error).mockReturnValue(41);
    vi.mocked(api.approveReview).mockRejectedValueOnce(new Error(reason)).mockResolvedValueOnce({ review_status: "approved" } as never);
    await user.click(await button("Approve"));
    await screen.findByText(reason);
    await user.click(await button("Approve"));

    await vi.waitFor(() => expect(toast.dismiss).toHaveBeenCalledExactlyOnceWith(41));
    expect(screen.queryByText(reason)).not.toBeInTheDocument();
  });

  it("keeps the note of a decision that was refused, and clears it once recorded", async () => {
    const { user } = show();
    vi.mocked(api.approveReview).mockRejectedValueOnce(new Error(reason)).mockResolvedValueOnce({ review_status: "approved" } as never);
    const note = await screen.findByPlaceholderText(/note/i);
    await user.type(note, "Looks right to me");
    await user.click(await button("Approve"));
    await screen.findByText(reason);
    expect(note).toHaveValue("Looks right to me");

    await user.click(await button("Approve"));
    await vi.waitFor(() => expect(note).toHaveValue(""));
  });

  it.each([
    ["a review", "main", "Merge", api.mergeReview],
    ["a branch", "lane", "Merge into main", api.mergeBranch],
  ] as const)("keeps offering to update %s's branch when its conflicts are left for later, with the focus back on it", async (_, branch, press, merge) => {
    const { user } = show(branch);
    vi.mocked(merge as typeof api.mergeBranch).mockRejectedValue(protectedMain);
    vi.mocked(api.updateBranch).mockResolvedValue(conflicts);
    await user.click(await button(press));
    await confirmWith(user, "Merge");
    await user.click(await button("Update lane from main"));
    const resolver = await screen.findByRole("dialog");
    await user.click(within(resolver).getByRole("button", { name: "Cancel" }));

    expect(await button("Update lane from main")).toHaveFocus();
    expect(screen.getAllByText(protectedMain.message)[0]).toBeInTheDocument();
  });

  it("keeps offering the update when it failed, and drops the offer once its conflicts are resolved", async () => {
    const { user } = show();
    vi.mocked(api.mergeReview).mockRejectedValue(protectedMain);
    vi.mocked(api.updateBranch)
      .mockRejectedValueOnce(new Error("Try again in a minute"))
      .mockResolvedValueOnce(conflicts)
      .mockResolvedValueOnce({ status: "merged" });
    await user.click(await button("Merge"));
    await confirmWith(user, "Merge");
    await user.click(await button("Update lane from main"));
    await vi.waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("Couldn't update the branch", "Try again in a minute"));

    await user.click(await button("Update lane from main"));
    await user.click(await screen.findByRole("radio", { name: /Use theirs/ }));
    await user.click(screen.getByRole("button", { name: /Complete merge/ }));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Update lane from main" })).not.toBeInTheDocument());
    expect(screen.queryByText("Try again in a minute")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Merge" })).toBeInTheDocument();
  });

  it("turns a review's Merge into the update it offers, so the focus is still on it", async () => {
    const { user } = show();
    vi.mocked(api.mergeReview).mockRejectedValue(protectedMain);
    const merge = await button("Merge");
    await user.click(merge);
    await confirmWith(user, "Merge");

    expect(await button("Update lane from main")).toBe(merge);
    expect(merge).toHaveFocus();
  });

  it.each([
    ["Merge", "main"],
    ["Merge into main", "lane"],
  ])("opens %s's dialog with the focus on Cancel, and says it makes one new version", async (press, branch) => {
    const { user } = show(branch);
    await user.click(await button(press));
    const dialog = await screen.findByRole("dialog");

    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(dialog).toHaveTextContent('"lane" merges into "main" as one new version. Nothing goes live until a version is published.');
    expect(dialog).toHaveTextContent("There is no undo. To go back, open the version of main before it and save that again.");
  });
});

describe("ActivityFeed on an approval that no longer counts", () => {
  const show = (initialReviewId: string | null) =>
    render(<ActivityFeed workflowId="wf" branch="main" refreshKey={0} onChanged={vi.fn()} onMerged={vi.fn()} initialReviewId={initialReviewId} />);
  const approvedReview: api.ReviewSummary = { ...review, status: "approved", target_protected: true, approval_current: false, approval_stale_reason: "moved" };

  it.each([
    ["the branch moved", approvedReview, "approval out of date"],
    ["it covers the branch as it is", { ...approvedReview, approval_current: true, approval_stale_reason: null }, "approved"],
    ["the target takes any approval", { ...approvedReview, target_protected: false }, "approved"],
  ])("a folded card reads by its list when %s", async (_, row, badge) => {
    vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews: [row] });
    show(null);
    expect(await screen.findByText(badge)).toBeInTheDocument();
    expect(screen.queryByText(badge === "approved" ? "approval out of date" : "approved")).not.toBeInTheDocument();
  });

  it.each([
    ["moved", "no longer counts: the branch has changed since"],
    ["unversioned", "no longer counts: it was given before approvals covered one exact version"],
    ["replaced", "no longer counts: a later decision took its place"],
    ["left", "no longer counts: they can't decide reviews here any more"],
  ] as const)("says why one that is %s doesn't count, without the colour of one that does", async (lapsed, why) => {
    const approval = { id: "a1", reviewer_id: "u2", reviewer_name: "Maya", decision: "approved", created_at: null };
    vi.mocked(api.getReview).mockResolvedValue({
      ...approvedDetail,
      approvals: [{ ...approval, lapsed }, { ...approval, id: "a2", reviewer_name: "Ben", lapsed: null }] as api.ReviewApproval[],
    });
    show("r1");

    const row = (await screen.findByText(new RegExp(why))).parentElement!;
    expect(row).toHaveTextContent("Maya");
    const counts = screen.getByText("Ben").parentElement!;
    expect(counts).not.toHaveTextContent("no longer counts");
    expect(within(counts).getByText("approved")).toHaveStyle({ color: "var(--orchestr-success)" });
    expect(within(row).getByText("approved")).toHaveStyle({ color: "var(--orchestr-ink-subtle)" });
  });

  it("says of an approval given where every rule stops everybody that everybody’s work is in it, and nothing of any other", async () => {
    const approval = { id: "a1", reviewer_name: "Priya", decision: "approved", created_at: null, lapsed: null };
    vi.mocked(api.getReview).mockResolvedValue({
      ...approvedDetail,
      approvals: [
        { ...approval, nobody_else_could: true },
        { ...approval, id: "a2", reviewer_name: "Ben", nobody_else_could: false },
      ] as api.ReviewApproval[],
    });
    show("r1");

    expect((await screen.findByText("Priya")).parentElement!).toHaveTextContent("everybody’s work is in it");
    expect(screen.getByText("Ben").parentElement!).not.toHaveTextContent("everybody’s work");
  });
});

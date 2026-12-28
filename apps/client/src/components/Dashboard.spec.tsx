import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import * as templatesApi from "@/api/templates";
import Dashboard from "@/components/Dashboard";
import { draftKeyOf, loadDrafts, saveDraft } from "@/lib/drafts";
import { useOrgs } from "@/store/useOrgs";
import { useWorkflow } from "@/store/useWorkflow";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/lib/useSessionUserId", () => ({ useSessionUserId: () => "u1" }));
vi.mock("@/api/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof agent>()),
  composerClear: vi.fn(),
}));
vi.mock("@/api/templates", async (importOriginal) => ({
  ...(await importOriginal<typeof templatesApi>()),
  listTemplates: vi.fn(),
}));
vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listWorkflows: vi.fn(),
}));

const composerClear = vi.mocked(agent.composerClear);
const listWorkflows = vi.mocked(api.listWorkflows);
const listTemplates = vi.mocked(templatesApi.listTemplates);

const page = (names: string[], total = names.length) => ({
  workflows: names.map((name) => ({ id: name, name, active: true, node_count: 2, node_types: [] }) as unknown as api.WorkflowSummary),
  total,
  has_more: names.length < total,
  offset: 0,
  limit: 50,
});
/** So many workflows that they can be searched. */
const enough = (...names: string[]) => page([...names, ...Array.from({ length: 7 - names.length }, (_, i) => `Filler ${i}`)]);
const emptyState = () => screen.queryByRole("heading", { name: "Build your first workflow" });
const failure = () => screen.queryByRole("alert");
const retry = () => screen.getByRole("button", { name: "Retry" });

const unloaded = useWorkflow.getInitialState();

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useWorkflow.setState(unloaded, true);
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: null });
  listWorkflows.mockResolvedValue(page([]));
  listTemplates.mockResolvedValue({ templates: [] });
  composerClear.mockResolvedValue({ cleared: true });
});

const summary = (slug: string, over: Partial<templatesApi.TemplateSummary> = {}): templatesApi.TemplateSummary => ({
  slug,
  title: `The ${slug}`,
  outcome: `What the ${slug} does.`,
  categories: [],
  shows: "",
  revision: 1,
  verified_at: "2026-12-20",
  trigger: null,
  apps: [],
  ai_providers: [],
  needs_public_url: false,
  needs_one_click: false,
  needs_webhook_secret: false,
  available: true,
  blocked_by: [],
  node_types: [],
  line: { place: 1, icon: "slack.send_channel_message" },
  ...over,
});
const draftOf = (name: string, id: string, minutesAgo: number) => ({
  id,
  name,
  ir: { name, nodes: [{ id: "trigger" }, { id: "send" }] },
  savedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
});
const keep = (...drafts: ReturnType<typeof draftOf>[]) => drafts.forEach((d) => saveDraft("u1", draftKeyOf("u1", null, d.id), d));
const templateNames = () => screen.queryAllByRole("link", { name: /^The / }).map((a) => a.textContent);
const draftNames = () => within(screen.getByRole("list", { name: "Drafts" })).getAllByRole("link").map((a) => a.textContent);
const LEADS = "0f0f0f0f-0000-4000-8000-000000000001";

it("shows only what runs as Active, a switched-off workflow under Off, and one never published under Not live yet", async () => {
  const listed = enough("Runs", "Switched off", "Draft");
  Object.assign(listed.workflows[1]!, { off_since: "2026-12-25T11:52:00.000Z" });
  Object.assign(listed.workflows[2]!, { active: false });
  listWorkflows.mockResolvedValue(listed);
  render(<Dashboard />);
  await screen.findByText("Runs");
  const shown = () => ["Runs", "Switched off", "Draft"].filter((name) => screen.queryByRole("heading", { name }));

  for (const [filter, name] of [["Active", "Runs"], ["Off", "Switched off"], ["Not live yet", "Draft"]]) {
    await userEvent.click(screen.getByRole("button", { name: filter }));
    await waitFor(() => expect(shown()).toEqual([name]));
  }
  await userEvent.click(screen.getByRole("button", { name: "All" }));
  await waitFor(() => expect(shown()).toHaveLength(3));
});

it("offers a search and filters from seven workflows on, and keeps them while they hide something", async () => {
  const search = () => screen.queryByRole("textbox", { name: "Search workflows" });
  listWorkflows.mockResolvedValue(page(["1", "2", "3", "4", "5", "6"]));
  const { unmount } = render(<Dashboard />);
  await screen.findByText("6");
  expect([search(), screen.queryByRole("button", { name: "Active" })]).toEqual([null, null]);
  unmount();

  listWorkflows.mockResolvedValue(page(["1", "2", "3", "4", "5", "6", "7"]));
  render(<Dashboard />);
  await screen.findByText("7");
  await userEvent.type(search()!, "3");
  act(() => useWorkflow.setState((s) => ({ workflows: s.workflows.slice(0, 6), dashboardTotal: 6 })));
  expect(search()).toHaveValue("3");
  await userEvent.clear(search()!);
  expect(search()).toBeNull();
});

describe("Dashboard of an empty workspace", () => {
  it("leads with New workflow alone, and offers no example", async () => {
    render(<Dashboard />);

    await waitFor(() => expect(emptyState()).toBeInTheDocument());
    expect(screen.getAllByRole("button").map((b) => [b.textContent, b.getAttribute("data-variant")])).toEqual([["New workflow", "ai"]]);
    expect(screen.queryByText(/example/i)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "New workflow" }));
    expect(push.mock.calls).toEqual([["/workflows/compose"]]);
  });

  it("names a team's workspace, and doesn't wait for the name", async () => {
    useOrgs.setState({ orgs: [], loaded: false, activeOrgId: "org-a" });
    render(<Dashboard />);
    expect(await screen.findByRole("heading", { name: "Build the first workflow" })).toBeInTheDocument();

    act(() => useOrgs.setState({ orgs: [{ id: "org-a", name: "Acme", is_personal: false, role: "owner" }], loaded: true }));
    expect(screen.getByRole("heading", { name: "Build the first workflow in Acme" })).toBeInTheDocument();
  });

  it("offers the templates that have a line, by name and in their order, each opening on the unsaved canvas", async () => {
    listTemplates.mockResolvedValue({
      templates: [summary("list", { line: { place: 2, icon: "x.y" } }), summary("unlined", { line: null }), summary("lead"), summary("news", { line: { place: 3, icon: "x.y" } })],
    });
    render(<Dashboard />);

    await waitFor(() => expect(templateNames()).toEqual(["The lead", "The list", "The news"]));
    expect(screen.getByText("or start from a template")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "The lead" })).toHaveAttribute("href", "/workflows/compose?template=lead");
    expect(screen.getByText("What the lead does.")).toHaveAttribute("role", "tooltip");
  });

  it("shows three at most: one this instance can't run gives up its place, one that only lacks a public address keeps it", async () => {
    listTemplates.mockResolvedValue({
      templates: [
        summary("one", { blocked_by: ["needs_public_url"], available: false }),
        summary("two", { line: { place: 2, icon: "x.y" }, blocked_by: ["needs_one_click"], available: false }),
        summary("three", { line: { place: 3, icon: "x.y" } }),
        summary("four", { line: { place: 4, icon: "x.y" } }),
      ],
    });
    render(<Dashboard />);
    await waitFor(() => expect(templateNames()).toEqual(["The one", "The three", "The four"]));
  });

  it("says nothing of templates that don't load", async () => {
    listTemplates.mockRejectedValue(new Error("Couldn't reach the server"));
    render(<Dashboard />);
    await waitFor(() => expect(emptyState()).toBeInTheDocument());
    await act(async () => undefined);
    expect(screen.queryByText("or start from a template")).toBeNull();
    expect(failure()).toBeNull();
  });

  it("offers a draft to go on with in place of the templates", async () => {
    listTemplates.mockResolvedValue({ templates: [summary("lead")] });
    keep(draftOf("Lead list", LEADS, 2));
    render(<Dashboard />);

    expect(await screen.findByText("or continue")).toBeInTheDocument();
    expect(draftNames()).toEqual(["Lead list Draft, 2m ago"]);
    expect(screen.getByRole("link", { name: /^Lead list/ })).toHaveAttribute("href", `/workflows/compose?draft=${LEADS}`);
    expect(templateNames()).toEqual([]);
    expect(listTemplates).not.toHaveBeenCalled();
  });
});

describe("Dashboard's drafts", () => {
  const bin = (name: string) => screen.getByRole("button", { name: `Delete the draft “${name}”` });

  it("stand above the workflows, with no template beside them", async () => {
    listWorkflows.mockResolvedValue(page(["Order sync"]));
    listTemplates.mockResolvedValue({ templates: [summary("lead")] });
    keep(draftOf("Lead list", LEADS, 2));
    render(<Dashboard />);

    const card = await screen.findByText("Order sync");
    expect(screen.getByRole("list", { name: "Drafts" }).compareDocumentPosition(card)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByText("or continue")).toBeNull();
    expect(listTemplates).not.toHaveBeenCalled();
  });

  it("stay in reach while the workflows can't be loaded", async () => {
    listWorkflows.mockRejectedValue(new Error("down"));
    keep(draftOf("Lead list", LEADS, 2));
    render(<Dashboard />);
    await waitFor(() => expect(failure()).toBeInTheDocument());
    expect(draftNames()).toHaveLength(1);
  });

  it("show the three newest, and the older ones once asked", async () => {
    keep(...["a", "b", "c", "d", "e"].map((name, i) => draftOf(name, `0f0f0f0f-0000-4000-8000-00000000000${i}`, i + 1)));
    render(<Dashboard />);
    await screen.findByText("or continue");
    expect(draftNames().map((n) => n![0])).toEqual(["a", "b", "c"]);
    await userEvent.click(screen.getByRole("button", { name: "2 older drafts" }));
    expect(draftNames().map((n) => n![0])).toEqual(["a", "b", "c", "d", "e"]);
    expect(screen.queryByRole("button", { name: /older draft/ })).toBeNull();
    expect(screen.getByRole("link", { name: /^d / })).toHaveFocus();
  });

  it("show a single older one in the place its own line would take", async () => {
    keep(...["a", "b", "c", "d"].map((name, i) => draftOf(name, `0f0f0f0f-0000-4000-8000-00000000000${i}`, i + 1)));
    render(<Dashboard />);
    await screen.findByText("or continue");
    expect(draftNames()).toHaveLength(4);
    expect(screen.queryByRole("button", { name: /older draft/ })).toBeNull();
  });

  it("are found by name, and are neither active nor off", async () => {
    listWorkflows.mockResolvedValue(enough("Order sync"));
    keep(draftOf("Late payments", LEADS, 2));
    render(<Dashboard />);
    await screen.findByText("Order sync");
    const drafts = () => (screen.queryByRole("list", { name: "Drafts" }) ? draftNames().length : 0);
    const none = () => screen.queryByText(/^No workflows match/) !== null;
    const search = screen.getByRole("textbox", { name: "Search workflows" });

    await userEvent.type(search, "PAYments");
    expect([drafts(), none()]).toEqual([1, false]);
    await waitFor(() => expect(screen.queryByText("Order sync")).toBeNull());
    await userEvent.clear(search);
    await userEvent.type(search, "order");
    expect([drafts(), none()]).toEqual([0, false]);
    await userEvent.type(search, "xyz");
    expect([drafts(), none()]).toEqual([0, true]);
    await userEvent.clear(search);

    for (const [filter, shown] of [["Active", 0], ["Off", 0], ["Not live yet", 1], ["All", 1]] as const) {
      await userEvent.click(screen.getByRole("button", { name: filter }));
      expect([filter, drafts()]).toEqual([filter, shown]);
    }
  });

  it("that two tabs left in different states each open what their own line says", async () => {
    keep(draftOf("Leads", LEADS, 2));
    saveDraft("u1", draftKeyOf("u1", null, "other-tab"), { ...draftOf("Leads", LEADS, 9), ir: { nodes: [], edges: [] } });
    render(<Dashboard />);
    await screen.findByText("or continue");
    const links = within(screen.getByRole("list", { name: "Drafts" })).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual([`/workflows/compose?draft=${LEADS}`, "/workflows/compose?copy=other-tab"]);
  });

  it("are deleted only once asked, with their chat, and hand the focus on", async () => {
    keep(draftOf("Lead list", LEADS, 2));
    render(<Dashboard />);
    await userEvent.click(await screen.findByRole("button", { name: /^Delete the draft/ }));
    const question = screen.getByRole("dialog", { name: "Delete “Lead list”?" });
    expect(question).toHaveAccessibleDescription("Draft from 2m ago, 2 steps. It's only in this browser and can't be brought back.");
    await userEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(loadDrafts("u1", null)).toHaveLength(1);
    expect(composerClear).not.toHaveBeenCalled();
    expect(bin("Lead list")).toHaveFocus();

    await userEvent.click(bin("Lead list"));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(loadDrafts("u1", null)).toEqual([]);
    expect(composerClear.mock.calls).toEqual([[{ scratch: true, draftId: LEADS }]]);
    expect(screen.queryByText("or continue")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "New workflow" })).toHaveFocus());
  });
});

describe("Dashboard cards", () => {
  it("label the example, and a copy of it like any other workflow", async () => {
    const { workflows, ...rest } = page(["Example: invoice", "Copy of it"]);
    listWorkflows.mockResolvedValue({ ...rest, workflows: [{ ...workflows[0]!, source: "example" }, { ...workflows[1]!, source: "composer" }] });
    render(<Dashboard />);

    expect(await screen.findByText("Copy of it")).toBeInTheDocument();
    expect(screen.getAllByText("Example")).toHaveLength(1);
  });
});

describe("Dashboard's heading", () => {
  const heading = () => screen.getByRole("heading", { name: /^Workflows/ });
  const naming = () => screen.queryByRole("status", { name: "Loading your team's name" });
  afterEach(() => useOrgs.setState({ orgs: [], activeOrgId: null }));

  it("says a team's name is on its way, never that this is your own workspace, until the list says it", () => {
    useOrgs.setState({ orgs: [], activeOrgId: "o-acme" });
    render(<Dashboard />);
    expect(heading()).toHaveTextContent(/^Workflows ·$/);
    expect(naming()).toBeInTheDocument();

    act(() => useOrgs.setState({ orgs: [{ id: "o-acme", name: "Acme", is_personal: false, role: "member" }] }));
    expect(heading()).toHaveTextContent(/^Workflows · Acme$/);
    expect(naming()).toBeNull();
  });

  it("names nothing in your own workspace", () => {
    render(<Dashboard />);
    expect(heading()).toHaveTextContent(/^Workflows$/);
    expect(naming()).toBeNull();
  });
});

describe("Dashboard when its list fails to load", () => {
  it("says so in a plain sentence with a Retry, and calls nobody's workspace empty", async () => {
    listWorkflows.mockRejectedValueOnce(new api.ApiError("Internal server error", 500));
    render(<Dashboard />);

    await waitFor(() => expect(failure()).toHaveTextContent("Couldn't load your workflows."));
    expect(screen.queryByText(/Internal server error/)).toBeNull();
    expect(emptyState()).toBeNull();
    expect(screen.getByRole("button", { name: "New workflow" })).toBeInTheDocument();

    await userEvent.click(retry());

    await waitFor(() => expect(emptyState()).toBeInTheDocument());
    expect(failure()).toBeNull();
  });

  it("shows the empty state only once a load has answered", async () => {
    let answer = (): void => undefined;
    listWorkflows.mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve(page([])))));
    render(<Dashboard />);

    expect(screen.getByText("Loading workflows...")).toBeInTheDocument();
    expect(emptyState()).toBeNull();
    answer();
    await waitFor(() => expect(emptyState()).toBeInTheDocument());
  });

  it("keeps the workflows on screen when a refresh fails, through a Retry that hands focus to them", async () => {
    listWorkflows.mockResolvedValueOnce(page(["Order sync"]));
    const { unmount } = render(<Dashboard />);
    await screen.findByText("Order sync");
    unmount();
    listWorkflows.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<Dashboard />);

    expect(screen.getByText("Order sync")).toBeInTheDocument();
    await waitFor(() => expect(failure()).toHaveTextContent("Couldn't refresh your workflows, so this list may be out of date."));
    expect(screen.getByText("Order sync")).toBeInTheDocument();

    let answer = (): void => undefined;
    listWorkflows.mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve(page(["Order sync", "Invoices"])))));
    retry().focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.getByText("Order sync")).toBeInTheDocument();
    answer();

    expect(await screen.findByText("Invoices")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    await waitFor(() => expect(screen.getByRole("group", { name: "Your workflows" })).toHaveFocus());
  });

  it("a further page that fails is retried where it was asked for, and keeps the ones before it", async () => {
    listWorkflows.mockResolvedValueOnce(page(["Order sync"], 2));
    render(<Dashboard />);
    listWorkflows.mockRejectedValueOnce(new api.ApiError("Internal server error", 500));
    await userEvent.click(await screen.findByRole("button", { name: "Load more" }));

    await waitFor(() => expect(failure()).toHaveTextContent("Couldn't load more workflows."));
    expect(screen.getByText("Order sync")).toBeInTheDocument();
    listWorkflows.mockResolvedValueOnce({ ...page(["Invoices"]), total: 2, offset: 1 });
    await userEvent.click(retry());

    expect(await screen.findByText("Invoices")).toBeInTheDocument();
    expect(screen.getByText("Order sync")).toBeInTheDocument();
    expect(listWorkflows).toHaveBeenLastCalledWith({ limit: 50, offset: 1 });
  });

  it("forgets a failure once the dashboard is opened again, however late the old load gives up", async () => {
    let giveUp = (): void => undefined;
    listWorkflows.mockReturnValueOnce(new Promise((_, reject) => (giveUp = () => reject(new TypeError("Failed to fetch")))));
    const first = render(<Dashboard />);
    first.unmount();
    listWorkflows.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const second = render(<Dashboard />);
    await waitFor(() => expect(failure()).toHaveTextContent("Couldn't load your workflows."));
    second.unmount();

    let answer = (): void => undefined;
    listWorkflows.mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve(page(["Order sync"])))));
    render(<Dashboard />);
    expect(screen.getByText("Loading workflows...")).toBeInTheDocument();
    expect(failure()).toBeNull();
    await act(async () => giveUp());
    expect(failure()).toBeNull();
    await act(async () => answer());
    expect(screen.getByText("Order sync")).toBeInTheDocument();
  });

  describe("while two loads of the list are out, as the logo starts them", () => {
    const twoLoads = () => {
      const [first, second] = [Promise.withResolvers<ReturnType<typeof page>>(), Promise.withResolvers<ReturnType<typeof page>>()];
      listWorkflows.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      render(<Dashboard />);
      void useWorkflow.getState().fetchWorkflows();
      return { first, second };
    };

    it("shows the list the first one brought, whatever becomes of the second", async () => {
      const { first, second } = twoLoads();
      await act(async () => first.resolve(page(["Order sync"])));
      expect(screen.getByText("Order sync")).toBeInTheDocument();
      expect(failure()).toBeNull();
      await act(async () => second.reject(new TypeError("Failed to fetch")));

      expect(screen.getByText("Order sync")).toBeInTheDocument();
      expect(failure()).toHaveTextContent("Couldn't refresh your workflows, so this list may be out of date.");
    });

    it("shows it too when the second has already failed", async () => {
      const { first, second } = twoLoads();
      await act(async () => second.reject(new TypeError("Failed to fetch")));
      await act(async () => first.resolve(page(["Order sync"])));

      expect(screen.getByText("Order sync")).toBeInTheDocument();
    });

    it("never puts it back over the newer list", async () => {
      const { first, second } = twoLoads();
      await act(async () => second.resolve(page(["Invoices"])));
      await act(async () => first.resolve(page(["Order sync"])));

      expect(screen.getByText("Invoices")).toBeInTheDocument();
      expect(screen.queryByText("Order sync")).toBeNull();
    });
  });

  describe("once the workspace changed without a reload, as joining one does", () => {
    const enter = (orgId: string | null) => act(() => api.setActiveOrgId(orgId));
    const reopen = (view: ReturnType<typeof render>) => {
      view.unmount();
      enter("org-b");
      return Promise.withResolvers<ReturnType<typeof page>>();
    };
    afterEach(() => api.setActiveOrgId(null));

    it("never shows the list held from the one before, or a late one of it", async () => {
      const late = Promise.withResolvers<ReturnType<typeof page>>();
      listWorkflows.mockResolvedValueOnce(page(["Order sync"], 2)).mockReturnValueOnce(late.promise);
      const view = render(<Dashboard />);
      await screen.findByText("Order sync");
      void useWorkflow.getState().fetchWorkflows();
      const own = reopen(view);
      listWorkflows.mockReturnValueOnce(own.promise);
      render(<Dashboard />);

      expect(screen.queryByText("Order sync")).toBeNull();
      expect(screen.getByText("Loading workflows...")).toBeInTheDocument();
      await act(async () => late.resolve(page(["Order sync"])));
      expect(screen.queryByText("Order sync")).toBeNull();
      expect(screen.getByText("Loading workflows...")).toBeInTheDocument();
      await act(async () => own.resolve(page(["Invoices"])));
      expect(screen.getByText("Invoices")).toBeInTheDocument();
    });

    it.each([
      ["brings", (more: PromiseWithResolvers<ReturnType<typeof page>>) => more.resolve({ ...page(["Late"], 2), offset: 1 })],
      ["fails to bring", (more: PromiseWithResolvers<ReturnType<typeof page>>) => more.reject(new TypeError("Failed to fetch"))],
    ])("ignores what a further page asked for in the one before %s", async (_, settle) => {
      const more = Promise.withResolvers<ReturnType<typeof page>>();
      listWorkflows.mockResolvedValueOnce(page(["Order sync"], 2)).mockReturnValueOnce(more.promise);
      const view = render(<Dashboard />);
      await userEvent.click(await screen.findByRole("button", { name: "Load more" }));
      const own = reopen(view);
      listWorkflows.mockReturnValueOnce(own.promise);
      render(<Dashboard />);
      await act(async () => own.resolve(page(["Invoices"], 2)));
      await act(async () => settle(more));

      expect(screen.queryByText("Late")).toBeNull();
      expect(failure()).toBeNull();
      expect(screen.getByText("Showing 1 of 2")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Load more" })).toBeEnabled();
    });

    it("says nothing of a load of the one before that fails late", async () => {
      const late = Promise.withResolvers<ReturnType<typeof page>>();
      listWorkflows.mockReturnValueOnce(late.promise);
      render(<Dashboard />);
      enter("org-b");
      await act(async () => late.reject(new TypeError("Failed to fetch")));

      expect(failure()).toBeNull();
    });
  });

  it("drops a further page asked for before a refresh put the list back to its first", async () => {
    listWorkflows.mockResolvedValueOnce(page(["One"], 4));
    render(<Dashboard />);
    listWorkflows.mockResolvedValueOnce({ ...page(["Two"], 4), offset: 1 });
    await userEvent.click(await screen.findByRole("button", { name: "Load more" }));
    await screen.findByText("Two");

    let answer = (): void => undefined;
    listWorkflows.mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve({ ...page(["Three"], 4), offset: 2 }))));
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    listWorkflows.mockResolvedValueOnce(page(["One"], 4));
    await act(() => useWorkflow.getState().fetchWorkflows());
    await act(async () => answer());

    expect(screen.queryByText("Three")).toBeNull();
    expect(screen.getByText("Showing 1 of 4")).toBeInTheDocument();
    listWorkflows.mockResolvedValueOnce({ ...page(["Two"], 4), offset: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Two")).toBeInTheDocument();
    expect(listWorkflows).toHaveBeenLastCalledWith({ limit: 50, offset: 1 });
  });
});

describe("Searching the dashboard with more workflows than are loaded", () => {
  const next = (names: string[], offset: number, total: number) => ({ ...page(names), total, offset, has_more: offset + names.length < total });
  const search = () => screen.getByPlaceholderText("Search workflows…");
  let answers: (() => void)[];

  beforeEach(() => {
    answers = [];
    listWorkflows.mockImplementation((params) => {
      const at = params?.offset ?? 0;
      if (at === 0) return Promise.resolve(next(["Order sync"], 0, 9));
      const rest = [["Invoices"], ["Invoice totals", "a", "b", "c", "d", "e", "f"]];
      return new Promise((resolve) => answers.push(() => resolve(next(rest[at - 1]!, at, 9))));
    });
  });

  it("brings the rest, says so meanwhile, and only then what there is", async () => {
    render(<Dashboard />);
    await screen.findByText("Order sync");
    expect(listWorkflows).toHaveBeenCalledTimes(1);
    await userEvent.type(search(), "invoice t");

    expect(screen.getByRole("status")).toHaveTextContent("Looking through all 9 workflows…");
    expect(screen.queryByText(/No workflows match/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    await act(async () => answers[0]!());
    await act(async () => answers[1]!());

    expect(await screen.findByText("Invoice totals")).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(listWorkflows.mock.calls.map(([params]) => params?.offset)).toEqual([0, 1, 2]);
  });

  it("says that nothing matches once all of them are there, for a filter as well", async () => {
    render(<Dashboard />);
    await screen.findByText("Order sync");
    await userEvent.click(screen.getByRole("button", { name: "Off" }));
    await act(async () => answers[0]!());
    expect(screen.queryByText(/No workflows match/)).toBeNull();
    await act(async () => answers[1]!());

    expect(await screen.findByText("No workflows match this filter.")).toBeInTheDocument();
  });

  it("stops at a page that fails, and goes on from it with Retry", async () => {
    render(<Dashboard />);
    await screen.findByText("Order sync");
    listWorkflows.mockRejectedValueOnce(new api.ApiError("Internal server error", 500));
    await userEvent.type(search(), "invoices");

    await waitFor(() => expect(failure()).toHaveTextContent("Couldn't look through the rest of your workflows."));
    expect(screen.queryByText(/No workflows match/)).toBeNull();
    expect(listWorkflows).toHaveBeenCalledTimes(2);
    await userEvent.click(retry());
    await act(async () => answers[0]!());
    await act(async () => answers[1]!());
    expect(await screen.findByText("Invoices")).toBeInTheDocument();
  });
});

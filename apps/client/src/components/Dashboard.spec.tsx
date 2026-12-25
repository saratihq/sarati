import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import * as templatesApi from "@/api/templates";
import Dashboard from "@/components/Dashboard";
import { refreshComposerAvailability } from "@/lib/useComposerAvailable";
import { toast } from "@/lib/toast";
import { useOrgs } from "@/store/useOrgs";
import { useWorkflow } from "@/store/useWorkflow";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/api/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof agent>()),
  composerStatus: vi.fn(),
}));
vi.mock("@/api/templates", async (importOriginal) => ({
  ...(await importOriginal<typeof templatesApi>()),
  listTemplates: vi.fn(),
  openExample: vi.fn(),
}));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listWorkflows: vi.fn(),
}));

const composerStatus = vi.mocked(agent.composerStatus);
const listWorkflows = vi.mocked(api.listWorkflows);
const listTemplates = vi.mocked(templatesApi.listTemplates);

const page = (names: string[], total = names.length) => ({
  workflows: names.map((name) => ({ id: name, name, active: true, node_count: 2, node_types: [] }) as unknown as api.WorkflowSummary),
  total,
  has_more: names.length < total,
  offset: 0,
  limit: 50,
});
const emptyState = () => screen.queryByRole("heading", { name: "See a change before it ships" });
const failure = () => screen.queryByRole("alert");
const retry = () => screen.getByRole("button", { name: "Retry" });

const unloaded = useWorkflow.getInitialState();

beforeEach(() => {
  useWorkflow.setState(unloaded, true);
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: null });
  refreshComposerAvailability();
  composerStatus.mockResolvedValue({ available: true });
  listWorkflows.mockResolvedValue(page([]));
  listTemplates.mockResolvedValue({ templates: [] });
});

it("counts only what runs as Active, and shows a switched-off workflow under Off, one never published under Not live yet", async () => {
  const listed = page(["Runs", "Switched off", "Draft"]);
  Object.assign(listed.workflows[1]!, { off_since: "2026-12-25T11:52:00.000Z" });
  Object.assign(listed.workflows[2]!, { active: false });
  listWorkflows.mockResolvedValue(listed);
  render(<Dashboard />);
  await screen.findByText("Runs");
  const shown = () => ["Runs", "Switched off", "Draft"].filter((name) => screen.queryByRole("heading", { name }));
  expect(screen.getByText("Active", { selector: "p" }).nextElementSibling).toHaveTextContent(/^1$/);

  for (const [filter, name] of [["Active", "Runs"], ["Off", "Switched off"], ["Not live yet", "Draft"]]) {
    await userEvent.click(screen.getByRole("button", { name: filter }));
    await waitFor(() => expect(shown()).toEqual([name]));
  }
  await userEvent.click(screen.getByRole("button", { name: "All" }));
  await waitFor(() => expect(shown()).toHaveLength(3));
});

describe("Dashboard of an empty personal workspace", () => {
  const example = () => screen.getByRole("button", { name: "Open the example" });

  it("offers the example first and a workflow of your own second, with nothing about the composer", async () => {
    composerStatus.mockResolvedValue({ available: false, reason: "anthropic_api_key_missing" });
    render(<Dashboard />);

    await waitFor(() => expect(emptyState()).toBeInTheDocument());
    expect(screen.getByText("Run a small example, then review the change waiting for you.")).toBeInTheDocument();
    expect(example()).toHaveAttribute("data-variant", "ai");
    expect(screen.getAllByRole("button").filter((b) => b.getAttribute("data-variant") === "ai")).toHaveLength(1);
    expect(screen.queryByText(/API key|composer/i)).toBeNull();
  });

  it("asks for the example once however often it is pressed, says it is opening, and goes to its editor", async () => {
    const answer = Promise.withResolvers<{ workflow_id: string }>();
    vi.mocked(templatesApi.openExample).mockReturnValue(answer.promise);
    render(<Dashboard />);
    await waitFor(() => expect(emptyState()).toBeInTheDocument());
    await userEvent.dblClick(example());

    expect(screen.getByRole("button", { name: "Opening…" })).toHaveAttribute("aria-disabled", "true");
    await act(async () => answer.resolve({ workflow_id: "wf-example" }));
    expect(templatesApi.openExample).toHaveBeenCalledTimes(1);
    expect(push.mock.calls).toEqual([["/workflows/wf-example/edit"]]);
  });

  it("says why it couldn't be opened, and can be asked again", async () => {
    const failed = vi.spyOn(toast, "error");
    vi.mocked(templatesApi.openExample).mockRejectedValueOnce(new Error("The service is busy"));
    render(<Dashboard />);
    await waitFor(() => expect(emptyState()).toBeInTheDocument());
    await userEvent.click(example());

    await waitFor(() => expect(failed.mock.calls).toEqual([["Couldn't open the example", "The service is busy"]]));
    expect(example()).toBeEnabled();
    expect(push).not.toHaveBeenCalled();
  });
});

describe("Dashboard of an empty team workspace", () => {
  beforeEach(() => {
    const team: api.OrgSummary = { id: "org-a", name: "Acme", is_personal: false, role: "owner" };
    useOrgs.setState({ orgs: [team], loaded: true, activeOrgId: team.id });
  });

  it("offers a new workflow and no example", async () => {
    composerStatus.mockResolvedValue({ available: false, reason: "anthropic_api_key_missing" });
    render(<Dashboard />);

    expect(await screen.findByText("Build it on the canvas")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New workflow" })).toHaveAttribute("data-variant", "ai");
    expect(screen.queryByRole("button", { name: "Open the example" })).toBeNull();
    expect(screen.getByText(/AI composer needs an Anthropic API key for Acme/)).toBeInTheDocument();
  });

  it("offers no example while its workspaces are still loading", async () => {
    useOrgs.setState({ orgs: [], loaded: false });
    render(<Dashboard />);

    expect(await screen.findByText("Build your first workflow")).toBeInTheDocument();
    expect(emptyState()).toBeNull();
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
      if (at === 0) return Promise.resolve(next(["Order sync"], 0, 3));
      return new Promise((resolve) => answers.push(() => resolve(next([["Invoices"], ["Invoice totals"]][at - 1]!, at, 3))));
    });
  });

  it("brings the rest, says so meanwhile, and only then what there is", async () => {
    render(<Dashboard />);
    await screen.findByText("Order sync");
    expect(listWorkflows).toHaveBeenCalledTimes(1);
    await userEvent.type(search(), "invoice t");

    expect(screen.getByRole("status")).toHaveTextContent("Looking through all 3 workflows…");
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

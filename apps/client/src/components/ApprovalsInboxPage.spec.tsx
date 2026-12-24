import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ApprovalsInboxPage from "@/components/ApprovalsInboxPage";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import { clearLocalSession, LOCAL_SESSION_COOKIE } from "@/lib/localSession";
import { useToasts } from "@/lib/toast";
import { useApprovals } from "@/store/useApprovals";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listWaitingRuns: vi.fn(),
  sendRunEvent: vi.fn(),
}));
vi.mock("next/link", () => ({
  default: ({ href, className, children }: { href: string; className?: string; children: React.ReactNode }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

const listWaitingRuns = vi.mocked(api.listWaitingRuns);
const sendRunEvent = vi.mocked(api.sendRunEvent);

const wait = (over: Partial<api.WaitingRun>): api.WaitingRun => ({
  id: "u-1:r-1",
  run_id: "r-1",
  workflow_id: "wf-1",
  workflow_name: "Purchase order",
  step_key: "approve",
  node_id: "approve",
  waits: 1,
  topic: "approval",
  waiting_since: "2026-10-09T09:00:00.000Z",
  timeout_at: null,
  triggered_by: { id: "u-1", email: "ana@example.com", name: "Ana" },
  ...over,
});

describe("ApprovalsInboxPage", () => {
  beforeEach(() => {
    useApprovals.setState({ waiting: null, error: null, outOfDate: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    api.setActiveOrgId(null);
    clearLocalSession();
  });

  it.each([
    ["an empty list", [], "Nothing waiting for approval."],
    ["a list", [wait({})], "Purchase order"],
  ])("says that %s may be out of date once a refresh fails, until one works", async (_, runs, shown) => {
    listWaitingRuns.mockResolvedValue({ runs });
    render(<ApprovalsInboxPage />);
    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    listWaitingRuns.mockRejectedValue(new Error("Can't reach the Sarati server."));
    await act(() => useApprovals.getState().fetchWaiting());
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't refresh the approvals, so this list may be out of date.");
    expect(screen.getByText(shown)).toBeInTheDocument();

    listWaitingRuns.mockResolvedValue({ runs });
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByRole("group", { name: "Approvals" })).toHaveFocus();
  });

  it("leads from each row to the very run that waits", async () => {
    listWaitingRuns.mockResolvedValue({ runs: [wait({}), wait({ id: "u-1:r-2", run_id: "r-2" })] });
    render(<ApprovalsInboxPage />);
    const links = await screen.findAllByRole("link", { name: "Purchase order" });
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/workflows/wf-1/runs?run=r-1", "/workflows/wf-1/runs?run=r-2"]);
  });

  it.each(["Approve", "Reject"])("keeps the focus in the list once %s takes its row away", async (answer) => {
    listWaitingRuns.mockResolvedValue({ runs: ["a", "b"].map((n) => wait({ id: `u-1:${answer}-${n}`, run_id: `${answer}-${n}` })) });
    sendRunEvent.mockResolvedValue();
    render(<ApprovalsInboxPage />);
    const [first] = await screen.findAllByRole("button", { name: answer });
    act(() => first.focus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getAllByRole("button", { name: answer })).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("group", { name: "Approvals" })).toHaveFocus());
    act(() => useToasts.setState({ toasts: [] }));
  });

  it("says only why when it never loaded", async () => {
    listWaitingRuns.mockRejectedValue(new Error("Can't reach the Sarati server."));
    render(<ApprovalsInboxPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the Sarati server.");
    await act(() => useApprovals.getState().fetchWaiting());
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText("Nothing waiting for approval.")).not.toBeInTheDocument();
  });

  it("lists each wait of a run parked on two at once, and a decision names the one step it answers", async () => {
    const legal = wait({ step_key: "legal", node_id: "legal", topic: "legal" });
    const finance = wait({ step_key: "finance", node_id: "finance", topic: "finance" });
    listWaitingRuns.mockResolvedValue({ runs: [legal, finance] });
    sendRunEvent.mockResolvedValue();
    const user = userEvent.setup();
    render(<ApprovalsInboxPage />);

    const rows = await screen.findAllByRole("listitem");
    expect(rows.map((row) => within(row).getAllByText(/^(legal|finance)$/)[0]!.textContent)).toEqual([
      "legal",
      "finance",
    ]);

    await user.click(within(rows[1]!).getByRole("button", { name: "Approve" }));

    expect(sendRunEvent).toHaveBeenCalledTimes(1);
    expect(sendRunEvent).toHaveBeenCalledWith(
      "u-1:r-1",
      { topic: "finance", step_key: "finance", payload: expect.objectContaining({ decision: "approved" }) },
      undefined,
    );
    const left = screen.getAllByRole("listitem");
    expect(left).toHaveLength(1);
    expect(within(left[0]!).getAllByText("legal")).not.toHaveLength(0);
  });

  it("names its step on each row, so two waits on one topic can be told apart", async () => {
    listWaitingRuns.mockResolvedValue({
      runs: [
        wait({ step_key: "fork|0/manager", node_id: "manager" }),
        wait({ step_key: "fork|1/finance_lead", node_id: "finance_lead" }),
      ],
    });
    render(<ApprovalsInboxPage />);

    const rows = await screen.findAllByRole("listitem");
    expect(within(rows[0]!).getByText("fork|0/manager")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("fork|1/finance_lead")).toBeInTheDocument();
    expect(rows[0]!.textContent).not.toBe(rows[1]!.textContent);
  });

  it("shows the step's name, and its place too in a loop or where one step waits twice", async () => {
    const step_name = "Ask the manager";
    listWaitingRuns.mockResolvedValue({
      runs: [
        wait({ step_key: "node_4", node_id: "node_4", step_name }),
        wait({ step_key: "each#1/node_4", node_id: "node_4", step_name }),
        wait({ step_key: "charge#error/node_4", node_id: "node_4", step_name }),
        wait({ step_key: "notify#error/node_4", node_id: "node_4", step_name }),
      ],
    });
    render(<ApprovalsInboxPage />);

    const rows = await screen.findAllByRole("listitem");
    for (const row of rows) expect(within(row).getByText(step_name)).toBeInTheDocument();
    expect(rows.map((row) => within(row).queryByText(/node_4$/)?.textContent)).toEqual([
      undefined,
      "each#1/node_4",
      "charge#error/node_4",
      "notify#error/node_4",
    ]);
  });

  it.each([
    ["a workflow", "wf-1"],
    ["a run of no workflow", null],
  ])("on a phone %s is named in full above the buttons, and cut on one line only from 768 px on", async (_, workflow_id) => {
    listWaitingRuns.mockResolvedValue({ runs: [wait({ workflow_id })] });
    render(<ApprovalsInboxPage />);

    const name = await screen.findByText("Purchase order");
    expect(name).toHaveClass("md:truncate");
    expect(name).not.toHaveClass("truncate");
    expect(screen.getByText("approve")).toHaveClass("md:truncate");
    const text = name.closest(".flex-1")!;
    expect(text).toHaveClass("max-md:basis-full", "max-md:wrap-anywhere");
    expect(text).not.toContainElement(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByText("Ana").parentElement).toHaveClass("max-md:flex-wrap");
  });

  it("answers waits sharing one receive by topic alone, naming no step", async () => {
    listWaitingRuns.mockResolvedValue({ runs: [wait({ step_key: null, node_id: null, waits: 2 })] });
    sendRunEvent.mockResolvedValue();
    const user = userEvent.setup();
    render(<ApprovalsInboxPage />);

    const [row] = await screen.findAllByRole("listitem");
    expect(within(row!).getByText("2 waits share this decision — one will receive it")).toBeInTheDocument();
    await user.click(within(row!).getByRole("button", { name: "Approve" }));

    expect(sendRunEvent).toHaveBeenCalledWith(
      "u-1:r-1",
      { topic: "approval", payload: expect.objectContaining({ decision: "approved" }) },
      undefined,
    );
  });

  it("sends a rejection as and where it was decided when its Undo window closes after the session changed", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=ana; Path=/`;
    api.setActiveOrgId("org-a");
    listWaitingRuns.mockResolvedValue({ runs: [wait({})] });
    sendRunEvent.mockResolvedValue();
    const user = userEvent.setup();
    render(<ApprovalsInboxPage />);

    const [row] = await screen.findAllByRole("listitem");
    await user.click(within(row!).getByRole("button", { name: "Reject" }));
    // A workspace switch saves the new workspace before its reload, and the window can close in between.
    api.setActiveOrgId("org-b");
    useToasts.getState().dismiss(useToasts.getState().toasts.find((t) => t.title === "Rejected")!.id);

    await waitFor(() => expect(sendRunEvent).toHaveBeenCalledTimes(1));
    expect(sendRunEvent).toHaveBeenCalledWith(
      "u-1:r-1",
      { topic: "approval", step_key: "approve", payload: expect.objectContaining({ decision: "rejected" }) },
      { as: { token: "ana", orgId: "org-a" }, keepalive: true },
    );
  });

  it("sends a rejection still inside its Undo window when the page is left, as and where it was decided", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=ana; Path=/`;
    api.setActiveOrgId("org-a");
    listWaitingRuns.mockResolvedValue({ runs: [wait({})] });
    sendRunEvent.mockResolvedValue();
    const user = userEvent.setup();
    render(<ApprovalsInboxPage />);

    const [row] = await screen.findAllByRole("listitem");
    await user.click(within(row!).getByRole("button", { name: "Reject" }));
    expect(sendRunEvent).not.toHaveBeenCalled();

    // Signing out ends the session and the workspace before its navigation unloads the page.
    clearLocalSession();
    api.setActiveOrgId(null);
    window.dispatchEvent(new Event("pagehide"));

    await waitFor(() => expect(sendRunEvent).toHaveBeenCalledTimes(1));
    expect(sendRunEvent).toHaveBeenCalledWith(
      "u-1:r-1",
      { topic: "approval", step_key: "approve", payload: expect.objectContaining({ decision: "rejected" }) },
      { as: { token: "ana", orgId: "org-a" }, keepalive: true },
    );
  });

  it("holds its Retry, reading Retrying…, while the list loads again, says so afresh when that fails, and hands focus to what it lists once it loads", async () => {
    const again = Promise.withResolvers<Awaited<ReturnType<typeof api.listWaitingRuns>>>();
    const last = Promise.withResolvers<Awaited<ReturnType<typeof api.listWaitingRuns>>>();
    listWaitingRuns
      .mockRejectedValueOnce(new Error("Service unavailable"))
      .mockReturnValueOnce(again.promise)
      .mockReturnValueOnce(last.promise);
    const user = userEvent.setup();
    render(<ApprovalsInboxPage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await act(async () => again.reject(new Error("Service unavailable")));
    expect(added).toEqual(["Service unavailable"]);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve({ runs: [wait({})] }));
    expect(document.activeElement).toContainElement(screen.getByRole("listitem"));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });

  it("hands focus to what it lists when its own poll loads the list while Retry holds focus, no key pressed", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    listWaitingRuns.mockRejectedValueOnce(new Error("Service unavailable")).mockResolvedValue({ runs: [wait({})] });
    render(<ApprovalsInboxPage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());

    await act(async () => vi.advanceTimersByTime(10_000));
    expect(listWaitingRuns).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toContainElement(await screen.findByRole("listitem"));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });

  it("holds a Retry pressed while a poll is on its way until that poll answers", async () => {
    const poll = Promise.withResolvers<Awaited<ReturnType<typeof api.listWaitingRuns>>>();
    listWaitingRuns.mockRejectedValueOnce(new Error("Service unavailable")).mockReturnValueOnce(poll.promise);
    const user = userEvent.setup();
    render(<ApprovalsInboxPage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    act(() => void useApprovals.getState().fetchWaiting());

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(listWaitingRuns).toHaveBeenCalledTimes(2);
    await act(async () => poll.resolve({ runs: [wait({})] }));
    expect(document.activeElement).toContainElement(screen.getByRole("listitem"));
  });
});

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowRunsPage from "@/components/WorkflowRunsPage";
import { useAuth } from "@/store/useAuth";
import { announceNewKey, useNewKeys } from "@/store/useNewKeys";
import { useToasts } from "@/lib/toast";
import { useApprovals } from "@/store/useApprovals";
import { useOrgs } from "@/store/useOrgs";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listRuns: vi.fn(),
  getRun: vi.fn(),
  getWorkflowFailureEmails: vi.fn(() => Promise.resolve({ on: true, sent_as: "maker", all_off: false })),
  getStepOutput: vi.fn(),
  getRunAgainOffer: vi.fn(),
  getLoopRounds: vi.fn(() => Promise.resolve({ rounds: null, words: {} })),
  cancelRun: vi.fn(),
  listWaitingRuns: vi.fn(async () => ({ runs: [] })),
}));
let search = "";
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(search) }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock("@/components/WorkflowDetail", () => ({
  useWorkflowContext: () => ({ workflowId: "wf-1", workflowName: "Notify the channel" }),
}));

const listRuns = vi.mocked(api.listRuns);
const getRun = vi.mocked(api.getRun);
const getStepOutput = vi.mocked(api.getStepOutput);
const getRunAgainOffer = vi.mocked(api.getRunAgainOffer);
const cancelRun = vi.mocked(api.cancelRun);

const ME = "u-me";
const run = (over: Partial<api.ListedRun>): api.ListedRun => ({
  id: `${ME}:${over.run_id ?? "r"}`,
  run_id: "r",
  workflow_id: "wf-1",
  workflow_name: "Notify the channel",
  status: "completed",
  started_at: "2026-09-30T09:00:00.000Z",
  finished_at: "2026-09-30T09:00:01.000Z",
  duration_ms: 1000,
  error: null,
  source: "manual",
  triggered_by: { id: ME, email: "me@example.com", name: "Me" },
  ...over,
});

describe("WorkflowRunsPage", () => {
  afterEach(() => {
    vi.useRealTimers();
    getRun.mockReset();
    getStepOutput.mockReset();
    getRunAgainOffer.mockReset().mockRejectedValue(new Error("offline"));
    useAuth.setState({ user: null });
  });

  describe("a team workspace's runs", () => {
    const ada = { id: "u-ada", email: "ada@example.com", name: "Ada" };
    const teamRuns = [
      run({ run_id: "same", id: "u-ada:same", triggered_by: ada }),
      run({ run_id: "same" }),
      run({ run_id: "hook", id: "u-ada:hook", source: "webhook", status: "error", triggered_by: ada }),
      run({ run_id: "unnamed", id: "u-bo:unnamed", triggered_by: { id: "u-bo", email: "bo@example.com", name: null } }),
    ];
    beforeEach(() => {
      useAuth.setState({ user: { id: ME, email: "me@example.com", name: "Me" } as never });
      listRuns.mockResolvedValue({ runs: teamRuns });
      getRun.mockImplementation((id) => Promise.resolve({ ...run({ run_id: id }), steps: [{ step_key: `step of ${id}`, node_id: `step of ${id}`, status: "completed" }] }));
      Element.prototype.scrollIntoView = vi.fn();
    });
    afterEach(() => {
      search = "";
    });

    it("names the teammate who started a run, and neither you nor who set up a trigger", async () => {
      render(<WorkflowRunsPage />);
      const rows = await screen.findAllByRole("button", { expanded: false });
      expect(rows.map((row) => /by (\S+?)(?=Default)/.exec(row.textContent ?? "")?.[1] ?? null)).toEqual(["Ada", null, null, "bo@example.com"]);
    });

    it("leaves its name to the line above it, which has it already", async () => {
      render(<WorkflowRunsPage />);
      await screen.findAllByRole("button", { expanded: false });
      expect(screen.queryByRole("heading")).toBeNull();
    });

    it("says in words what started a run", async () => {
      listRuns.mockResolvedValue({ runs: [run({ source: "review_test" }), run({ run_id: "called", source: "sub_workflow" })] });
      render(<WorkflowRunsPage />);
      expect(await screen.findByText("review test")).toBeInTheDocument();
      expect(screen.getByText("sub workflow")).toBeInTheDocument();
    });

    it("opens a teammate's run by its own handle, one row at a time where two runs share a run id", async () => {
      render(<WorkflowRunsPage />);
      await userEvent.setup().click((await screen.findAllByRole("button", { expanded: false }))[0]!);
      expect(await screen.findByText("step of u-ada:same")).toBeInTheDocument();
      expect(new Set(getRun.mock.calls.map(([id]) => id))).toEqual(new Set(["u-ada:same"]));
      expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(1);
      expect(screen.getByText("Run ID: u-ada:same")).toBeInTheDocument();
    });

    it("shows your own run's short id, and the full id of any other person's, a trigger's included, as the API takes them", async () => {
      render(<WorkflowRunsPage />);
      const user = userEvent.setup();
      const rows = await screen.findAllByRole("button", { expanded: false });
      await user.click(rows[1]!);
      expect(await screen.findByText("Run ID: same")).toBeInTheDocument();
      await user.click(rows[2]!);
      expect(await screen.findByText("Run ID: u-ada:hook")).toBeInTheDocument();
    });

    it.each(["hook", "u-ada:hook"])("a link to a teammate's run opens it, given as %s", async (linked) => {
      search = `run=${encodeURIComponent(linked)}`;
      render(<WorkflowRunsPage />);
      expect(await screen.findByText("step of u-ada:hook")).toBeInTheDocument();
      expect(screen.queryByText("The run your link opens")).not.toBeInTheDocument();
    });

    it.each(["old", "u-ada:old"])("a link to a run the list doesn't hold fetches it and opens it above the list, given as %s", async (link) => {
      search = `run=${encodeURIComponent(link)}`;
      listRuns.mockImplementation(async (params) => ({
        runs: params?.run === link ? [run({ run_id: "old", id: "u-ada:old", triggered_by: ada })] : teamRuns,
      }));
      render(<WorkflowRunsPage />);
      expect(await screen.findByText("step of u-ada:old")).toBeInTheDocument();
      expect(screen.getByText("The run your link opens")).toBeInTheDocument();
      expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(teamRuns.length);
    });

    it("a link to a run that is gone says so, and the list stays", async () => {
      search = "run=long-gone";
      listRuns.mockImplementation(async (params) => ({ runs: params?.run ? [] : teamRuns }));
      render(<WorkflowRunsPage />);
      expect(await screen.findByText("The run your link points to is gone, or you can't open it.")).toBeInTheDocument();
      expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(teamRuns.length);
      expect(getRun).not.toHaveBeenCalled();
    });

    describe("in the team's own workspace", () => {
      const personal = { id: "o-me", name: "Me", is_personal: true, role: "owner" };
      const acme = { id: "o-acme", name: "Acme", is_personal: false, role: "member" };
      beforeEach(() => useOrgs.setState({ orgs: [personal, acme] as never, activeOrgId: acme.id }));
      afterEach(() => useOrgs.setState({ orgs: [], activeOrgId: null }));

      it("says who sees the runs, and lists only yours when asked", async () => {
        listRuns.mockImplementation(async (params) => ({ runs: params?.startedByMe ? [teamRuns[1]!] : teamRuns }));
        render(<WorkflowRunsPage />);
        expect(await screen.findAllByRole("button", { expanded: false })).toHaveLength(teamRuns.length);
        expect(screen.getByText("Everyone in Acme sees these runs and what each step returned.")).toBeInTheDocument();

        await userEvent.setup().click(screen.getByRole("button", { name: "Runs I started" }));
        expect(await screen.findAllByRole("button", { expanded: false })).toHaveLength(1);
        expect(screen.getByRole("button", { name: "Runs I started" })).toHaveAttribute("aria-pressed", "true");
      });

      it("still says a team sees them, and offers only yours, while the team's name isn't known", async () => {
        useOrgs.setState({ orgs: [] });
        listRuns.mockResolvedValue({ runs: teamRuns });
        render(<WorkflowRunsPage />);
        expect(await screen.findByText("Everyone in your team sees these runs and what each step returned.")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Runs I started" })).toBeInTheDocument();
      });

      it("an answer for the filter left behind never replaces the one chosen", async () => {
        let everyones = (_: { runs: api.ListedRun[] }) => {};
        listRuns.mockImplementation((params) =>
          params?.startedByMe ? Promise.resolve({ runs: [] }) : new Promise((resolve) => (everyones = resolve)),
        );
        render(<WorkflowRunsPage />);
        await userEvent.setup().click(screen.getByRole("button", { name: "Runs I started" }));
        expect(await screen.findByText("You haven't started a run of this workflow yet.")).toBeInTheDocument();
        await act(async () => everyones({ runs: teamRuns }));
        expect(screen.getByText("You haven't started a run of this workflow yet.")).toBeInTheDocument();
      });

      it("a personal workspace has neither the filter nor the line", async () => {
        useOrgs.setState({ activeOrgId: null });
        render(<WorkflowRunsPage />);
        await screen.findAllByRole("button", { expanded: false });
        expect(screen.queryByRole("group", { name: "Whose runs" })).not.toBeInTheDocument();
        expect(screen.queryByText(/sees these runs/)).not.toBeInTheDocument();
      });
    });
  });

  describe("a workflow with more runs than the page loads at once", () => {
    const many = (total: number) =>
      listRuns.mockImplementation(async (params) => ({ runs: Array.from({ length: Math.min(total, params?.limit ?? 50) }, (_, i) => run({ run_id: `r-${i}`, id: `${ME}:r-${i}` })) }));
    const more = () => screen.queryByRole("button", { name: "Load more" });

    it("shows the older ones too, and goes on until none are left", async () => {
      many(120);
      render(<WorkflowRunsPage />);
      expect(await screen.findByText("Showing the newest 50 runs")).toBeInTheDocument();
      await userEvent.click(more()!);
      expect(await screen.findByText("Showing the newest 100 runs")).toBeInTheDocument();
      expect(listRuns).toHaveBeenLastCalledWith({ workflowId: "wf-1", limit: 100, startedByMe: false });
      await userEvent.click(more()!);
      await waitFor(() => expect(document.querySelectorAll("li[id^='run-']")).toHaveLength(120));
      expect(more()).toBeNull();
    });

    it("says where the list ends when the service gives no more", async () => {
      many(500);
      render(<WorkflowRunsPage />);
      for (const shown of [50, 100, 150]) {
        await screen.findByText(`Showing the newest ${shown} runs`);
        await userEvent.click(more()!);
      }
      expect(await screen.findByText("These are the newest 200 runs. Older ones aren't listed here.")).toBeInTheDocument();
      expect(more()).toBeNull();
    });

    it("keeps those it has when more can't be loaded, and tries again with Retry", async () => {
      many(70);
      render(<WorkflowRunsPage />);
      await screen.findByText("Showing the newest 50 runs");
      listRuns.mockRejectedValueOnce(new api.ApiError("Internal server error", 500));
      await userEvent.click(more()!);
      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load more runs.");
      expect(document.querySelectorAll("li[id^='run-']")).toHaveLength(50);
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(document.querySelectorAll("li[id^='run-']")).toHaveLength(70));
      expect(listRuns.mock.calls.map(([params]) => params?.limit)).toEqual([50, 100, 100]);
    });

    it("says nothing of it below a short list", async () => {
      many(12);
      render(<WorkflowRunsPage />);
      await waitFor(() => expect(document.querySelectorAll("li[id^='run-']")).toHaveLength(12));
      expect(screen.queryByText(/newest/)).toBeNull();
    });
  });

  describe("cancelling a run", () => {
    const steps: api.RunStepInfo[] = [
      { step_key: "a", node_id: "a", name: "Send invite", status: "completed" },
      { step_key: "b", node_id: "b", name: "Ask Maya", status: "waiting", waiting: { kind: "event", until: null } },
    ];
    const parked = run({ run_id: "parked", status: "waiting" });
    const inTeamAs = (role: string) =>
      useOrgs.setState({ activeOrgId: "org-1", orgs: [{ id: "org-1", name: "Acme", is_personal: false, role } as api.OrgSummary] });
    const cancels = () => screen.queryAllByRole("button", { name: /^Cancel (the )?run/ });

    beforeEach(() => {
      useAuth.setState({ user: { id: ME, email: "me@example.com", name: "Me" } as never });
      useToasts.setState({ toasts: [] });
      cancelRun.mockReset().mockResolvedValue({ status: "cancelled" });
      listRuns.mockResolvedValue({ runs: [parked] });
      getRun.mockImplementation(async (id) => ({ ...run({ run_id: id, status: "waiting" }), steps }));
    });
    afterEach(() => useOrgs.setState({ activeOrgId: null, orgs: [] }));

    it("is offered in the list for a run that goes on or waits, and for no other", async () => {
      listRuns.mockResolvedValue({
        runs: [
          run({ run_id: "going", status: "running" }),
          parked,
          run({ run_id: "called", status: "running", source: "sub_workflow" }),
          run({ run_id: "done" }),
          run({ run_id: "failed", status: "error" }),
          run({ run_id: "stopped", status: "cancelled" }),
        ],
      });
      render(<WorkflowRunsPage />);
      await screen.findAllByRole("button", { expanded: false });
      expect(cancels().map((button) => button.closest("li")!.id)).toEqual([`run-${ME}:going`, `run-${ME}:parked`]);
    });

    it("stands once for a run, in the list or, opened, under its line", async () => {
      render(<WorkflowRunsPage />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { expanded: false }));
      expect(cancels().map((button) => button.textContent)).toEqual(["Cancel run"]);
    });

    it("makes way for Run again once the opened run has ended, though the list still says it runs", async () => {
      const version = { version_id: "v1", version_number: 1, live: true, in_the_way: null, variables: [], cannot_start: null };
      const goes_on = { changed: [], added: [], gone: [], asked_again: [] };
      const nothing = { at_work: [], done: [], failed: [], unsure: [], called: [], agents: [], other_account: [] };
      getRunAgainOffer.mockResolvedValue({ ...nothing, refusal: null, from: null, versions: [{ ...version, goes_on }] });
      listRuns.mockResolvedValue({ runs: [run({ run_id: "a", status: "running" })] });
      getRun.mockResolvedValue({ ...run({ run_id: "a", status: "error" }), steps: [] });
      render(<WorkflowRunsPage />);
      await userEvent.click(await screen.findByRole("button", { expanded: false }));
      expect(await screen.findByRole("button", { name: "Run again" })).toBeInTheDocument();
      expect(cancels()).toEqual([]);
    });

    it("says first what is done and what no longer waits, and leaves the run alone when told to", async () => {
      render(<WorkflowRunsPage />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: /^Cancel the run started/ }));
      const dialog = screen.getByRole("dialog", { name: "Cancel this run?" });
      expect(await within(dialog).findByRole("list", { name: "Done, and stays done" })).toHaveTextContent(/^Send invite$/);
      expect(dialog).toHaveTextContent("Stops waiting: “Ask Maya”.");
      expect(getRun).toHaveBeenCalledWith(parked.id, { stepOutputs: false });
      await user.click(within(dialog).getByRole("button", { name: "Keep it running" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(cancelRun).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /^Cancel the run started/ })).toHaveFocus();
    });

    const asked = async (detail: Partial<api.RunDetail>) => {
      getRun.mockResolvedValue({ ...run({ status: "running" }), steps: [], ...detail });
      render(<WorkflowRunsPage />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: /^Cancel the run started/ }));
      const dialog = screen.getByRole("dialog", { name: "Cancel this run?" });
      await waitFor(() => expect(dialog).not.toHaveTextContent("Looking up"));
      return { user, dialog };
    };
    const underWay = (step_key: string, name: string): api.RunStepInfo => ({ step_key, node_id: step_key, name, status: "running" });

    it.each<[string, Partial<api.RunDetail>, string]>([
      [
        "that a step under way may still finish",
        { steps: [underWay("agent", "Write emails")] },
        "No step has finished yet.“Write emails” is under way and may still finish.",
      ],
      [
        "the same of several",
        { steps: [underWay("a", "Write emails"), underWay("b", "Add row")] },
        "No step has finished yet.“Write emails” and “Add row” are under way and may still finish.",
      ],
      [
        "what a workflow it calls has done stays done, and the step that calls it isn't under way beside it",
        {
          steps: [steps[0]!, underWay("call", "Run the clean up")],
          calls: [{ run_id: "c", step_key: "call", workflow_id: "w", workflow_name: "Clean up", status: "running" }],
        },
        "Done, and stays doneSend inviteCancelled with it: the workflow “Clean up”. What it has already done stays done.",
      ],
      [
        "that its only step so far failed",
        { steps: [{ step_key: "a", node_id: "a", name: "Tell Slack", status: "error", continued: true }] },
        "Failed: “Tell Slack”.",
      ],
      [
        "the same of one the run doesn't go on from, while another branch still waits",
        { status: "waiting", steps: [{ step_key: "a", node_id: "a", name: "Tell Slack", status: "error", continued: false }, steps[1]!] },
        "Failed: “Tell Slack”.Stops waiting: “Ask Maya”.",
      ],
      [
        "the same under what is done",
        { status: "waiting", steps: [steps[0]!, { step_key: "a", node_id: "a", name: "Tell Slack", status: "error", continued: false }, steps[1]!] },
        "Done, and stays doneSend inviteFailed: “Tell Slack”.Stops waiting: “Ask Maya”.",
      ],
      [
        "which step waits for a time",
        { status: "waiting", steps: [steps[0]!, { ...steps[1]!, name: "Wait three days", waiting: { kind: "timer", until: "2026-12-30T12:00:00Z" } }] },
        "Done, and stays doneSend inviteStops waiting: “Wait three days”.",
      ],
      [
        "how often a step failed, outside its name",
        { steps: ["a", "b", "c", "d"].map((step_key) => ({ step_key, node_id: "a", name: "Send the email", status: "error", continued: true })) },
        "Failed: “Send the email”, 4 times.",
      ],
      [
        "that a test run has only replayed",
        { steps: [{ ...steps[0]!, pinned: true }] },
        "It has only replayed pinned data so far.",
      ],
      [
        "that a dry run has sent nothing, and no more",
        { dry_run: true, steps: [steps[0]!, underWay("agent", "Write emails")] },
        "It is a dry run, so it has sent nothing.",
      ],
    ])("says %s", async (_, detail, says) => {
      const { dialog } = await asked(detail);
      expect(dialog).toHaveTextContent(`No further step will start.${says}Keep it runningCancel run`, { normalizeWhitespace: true });
    });

    describe("while the question stands open", () => {
      const LATER = 3000;
      const answer = (detail: Partial<api.RunDetail>) => getRun.mockResolvedValue({ ...run({ status: "running" }), steps: [], ...detail });
      const later = () => act(() => vi.advanceTimersByTimeAsync(LATER));
      const openQuestion = async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
        render(<WorkflowRunsPage />);
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        await user.click(await screen.findByRole("button", { name: /^Cancel the run started/ }));
        return { user, dialog: screen.getByRole("dialog", { name: "Cancel this run?" }) };
      };
      afterEach(() => vi.useRealTimers());

      it("reads again what is done as the run goes on, leaves the focus alone, and keeps what it knew when a read fails", async () => {
        answer({ steps: [underWay("a", "Send invite")] });
        const { dialog } = await openQuestion();
        await within(dialog).findByText("No step has finished yet.");
        expect(within(dialog).getByRole("button", { name: "Keep it running" })).toHaveFocus();

        answer({ steps: [steps[0]!, underWay("b", "Add row")] });
        await later();
        expect(within(dialog).getByRole("list", { name: "Done, and stays done" })).toHaveTextContent(/^Send invite$/);
        expect(dialog).toHaveTextContent("“Add row” is under way and may still finish.");
        expect(within(dialog).getByRole("button", { name: "Keep it running" })).toHaveFocus();

        getRun.mockRejectedValue(new Error("down"));
        await later();
        expect(dialog).toHaveTextContent("“Add row” is under way and may still finish.");
        answer({ steps: [steps[0]!, { ...steps[0]!, step_key: "b", name: "Add row" }] });
        await later();
        expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Send invite", "Add row"]);
      });

      it("says only that the run has ended by itself, with one button that leads to its line, and asks no more, nor once it is closed", async () => {
        answer({ steps: [underWay("a", "Send invite")] });
        const { user, dialog } = await openQuestion();
        await within(dialog).findByText("No step has finished yet.");
        answer({ status: "completed", steps });
        await later();
        expect(dialog).toHaveTextContent(/^Cancel this run\?It has ended in the meantime\.Close$/);
        expect(within(dialog).getByRole("button")).toHaveFocus();
        const reads = getRun.mock.calls.length;
        await later();
        expect(getRun).toHaveBeenCalledTimes(reads);

        await user.keyboard("{Enter}");
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(cancelRun).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { expanded: false })).toHaveFocus();
        answer({ steps: [underWay("a", "Send invite")] });
        await user.click(screen.getByRole("button", { name: /^Cancel the run started/ }));
        await screen.findByText("No step has finished yet.");
        await user.click(screen.getByRole("button", { name: "Keep it running" }));
        const untilClosed = getRun.mock.calls.length;
        await later();
        expect(getRun).toHaveBeenCalledTimes(untilClosed);
      });
    });

    it("cancels once when pressed twice", async () => {
      cancelRun.mockReturnValue(new Promise(() => {}));
      const { user, dialog } = await asked({ steps });
      await user.dblClick(within(dialog).getByRole("button", { name: "Cancel run" }));
      expect(cancelRun).toHaveBeenCalledTimes(1);
    });

    it("cancels it by the id that finds a teammate's too, shows it so at once, and leaves focus on its line", async () => {
      const theirs = run({ run_id: "theirs", id: "u-ada:theirs", status: "running", triggered_by: { id: "u-ada", email: null, name: "Ada" } });
      listRuns.mockResolvedValue({ runs: [theirs] });
      render(<WorkflowRunsPage />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: /^Cancel the run started/ }));
      await screen.findByText("Done, and stays done");
      listRuns.mockResolvedValue({ runs: [{ ...theirs, status: "cancelled" }] });
      await user.click(screen.getByRole("button", { name: "Cancel run" }));
      expect(cancelRun).toHaveBeenCalledExactlyOnceWith("u-ada:theirs");
      expect(await screen.findByText("Cancelled")).toBeInTheDocument();
      expect(cancels()).toEqual([]);
      expect(screen.getByRole("button", { expanded: false })).toHaveFocus();
      expect(useToasts.getState().toasts.map(({ kind, title }) => [kind, title])).toEqual([["success", "Run cancelled"]]);
    });

    it("takes its decision out of the inbox's count at once", async () => {
      useApprovals.setState({ waiting: [{ ...parked, topic: "approval" } as unknown as api.WaitingRun] });
      render(<WorkflowRunsPage />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: /^Cancel the run started/ }));
      await screen.findByText("Done, and stays done");
      expect(useApprovals.getState().waiting).toHaveLength(1);
      await user.click(screen.getByRole("button", { name: "Cancel run" }));
      await waitFor(() => expect(useApprovals.getState().waiting).toEqual([]));
    });

    it("an opened run's steps are asked for again once it is cancelled", async () => {
      render(<WorkflowRunsPage />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { expanded: false }));
      await screen.findByText("Ask Maya");
      await user.click(screen.getByRole("button", { name: "Cancel run" }));
      const dialog = screen.getByRole("dialog");
      await within(dialog).findByText("Done, and stays done");
      const refused = { step_key: "a", node_id: "a", name: "Tell Slack", status: "error", cancelled: false, error: "HTTP 500" };
      const stopped = { step_key: "b", node_id: "b", name: "Ask Maya", status: "error", cancelled: true, error: "Cancelled before it finished" };
      getRun.mockResolvedValue({ ...run({ status: "cancelled" }), steps: [refused, stopped] });
      await user.click(within(dialog).getByRole("button", { name: "Cancel run" }));
      const line = async (name: string) => within((await screen.findByText(name)).closest("li")!);
      expect((await line("Tell Slack")).getByText("HTTP 500")).toHaveStyle({ color: "var(--orchestr-danger)" });
      expect((await line("Ask Maya")).getByText("Cancelled")).toHaveStyle({ color: "var(--orchestr-ink-muted)" });
      expect((await line("Ask Maya")).getByText("Ask Maya")).toHaveStyle({ color: "var(--orchestr-ink-muted)" });
      expect(screen.queryByText(stopped.error)).toBeNull();
    });

    it("says that a run had ended by itself before", async () => {
      cancelRun.mockResolvedValue({ status: "completed" });
      render(<WorkflowRunsPage />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: /^Cancel the run started/ }));
      await screen.findByText("Done, and stays done");
      await user.click(screen.getByRole("button", { name: "Cancel run" }));
      expect(useToasts.getState().toasts).toMatchObject([
        { kind: "info", title: "The run had already ended", description: "It completed before you cancelled it." },
      ]);
    });

    it("can still cancel when what it has done can't be looked up, and stays open when the cancel fails", async () => {
      getRun.mockRejectedValue(new Error("down"));
      cancelRun.mockRejectedValue(new Error("The engine can't be told"));
      render(<WorkflowRunsPage />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: /^Cancel the run started/ }));
      expect(await screen.findByText("Couldn't look up what it has done. That stays done.")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Cancel run" }));
      expect(useToasts.getState().toasts).toMatchObject([{ kind: "error", title: "Couldn't cancel the run", description: "The engine can't be told" }]);
      expect(screen.getByRole("button", { name: "Cancel run" })).toBeEnabled();
    });

    it("is there for a member, and not for a viewer, who may not edit", async () => {
      inTeamAs("member");
      render(<WorkflowRunsPage />);
      await screen.findByRole("button", { expanded: false });
      expect(cancels()).toHaveLength(1);
      act(() => inTeamAs("viewer"));
      expect(cancels()).toHaveLength(0);
    });
  });

  it("a history that can't be loaded has a Retry, which shows it", async () => {
    listRuns.mockRejectedValueOnce(new api.ApiError("Can't reach the server.", 0)).mockResolvedValue({ runs: [run({ run_id: "r-back" })] });
    render(<WorkflowRunsPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the server.");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(document.querySelectorAll("li[id^='run-']")).toHaveLength(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // The editor's Run is the one control that starts a run for every trigger kind; the overview has none.
  it("has the switch for emails about this workflow, even before it ever ran", async () => {
    listRuns.mockResolvedValue({ runs: [] });
    render(<WorkflowRunsPage />);
    expect(await screen.findByRole("switch", { name: "Email me when it fails" })).toBeChecked();
    expect(api.getWorkflowFailureEmails).toHaveBeenLastCalledWith("wf-1");
  });

  it("an empty history points to Run in the editor, never to the overview", async () => {
    listRuns.mockResolvedValue({ runs: [] });
    render(<WorkflowRunsPage />);

    const editor = await screen.findByRole("link", { name: "editor" });
    expect(editor).toHaveAttribute("href", "/workflows/wf-1/edit");
    expect(editor.parentElement?.textContent).toBe("No runs yet — start one with Run in the editor.");
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["/workflows/wf-1/edit"]);
  });

  // The statuses are the service's own words; `error` used to fall through as a grey, lower-case "error".
  it("names each status the service reports, and a failed run reads Failed in the failure colour", async () => {
    listRuns.mockResolvedValue({
      runs: [
        run({ run_id: "r-error", status: "error", error: "http.send_request failed: HTTP 404" }),
        run({ run_id: "r-cancelled", status: "cancelled" }),
        run({ run_id: "r-done", status: "completed" }),
      ],
    });
    render(<WorkflowRunsPage />);

    const failed = await screen.findByText("Failed");
    expect(failed).toHaveStyle({ color: "var(--orchestr-danger)" });
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.queryByText("error")).not.toBeInTheDocument();
    expect(screen.queryByText("cancelled")).not.toBeInTheDocument();
  });

  // jsdom lays nothing out: these are the classes that stack a row where its eight columns would be cut off.
  it("below 768 px a run is two lines with its error under them, and nothing it holds is cut off", async () => {
    useAuth.setState({ user: { id: ME, email: "me@example.com", name: "Me" } as never });
    listRuns.mockResolvedValue({
      runs: [
        run({
          run_id: "r-failed",
          status: "error",
          error: "Slack doesn't know #ordres",
          version_number: 12,
          duration_ms: 1400,
          triggered_by: { id: "u-ada", email: "ada@example.com", name: "Ada" },
        }),
        run({ run_id: "r-going", status: "running", duration_ms: null, finished_at: null }),
      ],
    });
    render(<WorkflowRunsPage />);

    const [failed, going] = await screen.findAllByRole("button", { expanded: false });
    expect(failed).toHaveClass("flex", "flex-wrap", "md:grid");
    expect(screen.getByText("Status").parentElement).toHaveClass("hidden", "md:grid");

    const second = within(failed!).getByText("v12").parentElement;
    expect(second).toHaveClass("order-2", "basis-full", "flex-wrap", "md:contents");
    expect(second).toHaveTextContent("manualby AdaDefaultv12");
    for (const badge of ["manual", "Default"]) expect(within(failed!).getByText(badge).parentElement).toHaveClass("max-md:flex");
    expect(second).not.toContainElement(within(failed!).getByText("1.4s"));
    expect(within(failed!).getByText("Slack doesn't know #ordres")).toHaveClass("order-3", "basis-full", "md:order-none");
    expect(failed!.querySelector("svg")).toHaveClass("order-1", "md:order-none");

    for (const absent of within(going!).getAllByText("—")) expect(absent).toHaveClass("max-md:hidden");
    expect(within(failed!).getByText("1.4s")).not.toHaveClass("max-md:hidden");
  });

  it("says whose key or agent started a run, your own ones' too, and nothing more for a person's or an unrecorded one", async () => {
    useAuth.setState({ user: { id: ME, email: "me@example.com", name: "Me" } as never });
    const ada = { id: "u-ada", email: "ada@example.com", name: "Ada" };
    const started = (id: string, over: Partial<api.ListedRun>): api.ListedRun => run({ run_id: id, id, ...over });
    listRuns.mockResolvedValue({
      runs: [
        started("1", { triggered_by: ada, started_by: { kind: "api_key", name: "Nightly CI" } }),
        started("2", { started_by: { kind: "agent", name: "Grok Build" } }),
        started("3", { triggered_by: ada, started_by: { kind: "agent", name: null } }),
        started("4", { triggered_by: ada, started_by: { kind: "person", name: null } }),
        started("5", { triggered_by: ada, started_by: null }),
        started("6", { started_by: { kind: "person", name: null } }),
        started("7", { triggered_by: ada, source: "webhook", started_by: null }),
      ],
    });
    render(<WorkflowRunsPage />);

    const rows = await screen.findAllByRole("button", { expanded: false });
    expect(rows.map((row) => within(row).queryByText(/^by /)?.textContent ?? null)).toEqual([
      "by Ada’s key Nightly CI",
      "by your assistant Grok Build",
      "by Ada’s assistant",
      "by Ada",
      "by Ada",
      null,
      null,
    ]);
  });

  it("a dry run is listed as one, never as a run that completed", async () => {
    listRuns.mockResolvedValue({
      runs: [run({ run_id: "r-dry", dry_run: true }), run({ run_id: "r-live", dry_run: false })],
    });
    render(<WorkflowRunsPage />);

    const rows = await screen.findAllByRole("button", { expanded: false });
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^Dry run/),
      expect.stringMatching(/^Completed/),
    ]);
  });

  // The markers are a dry run's own, as a live instance recorded them.
  it("a step your own refused key ended leads to a new one, and to anyone else reads as it was recorded", async () => {
    const error = "GitHub refused the key of the account for production, so \"Post\" can't run there. The owner of the GitHub key replaces it under Integrations.";
    const refused_key: api.RefusedKey = { connection_id: "c1", app: "GitHub", account: "me@example.com", trouble: "refused", replaced: false, note: null };
    listRuns.mockResolvedValue({ runs: [run({ status: "error", error })] });
    const step = { step_key: "post", node_id: "post", status: "error", error } as api.RunStepInfo;
    for (const [told, environment] of [[refused_key, "production"], [null, "production"], [null, null]] as const) {
      getRun.mockResolvedValue({ ...run({ status: "error", error }), environment, steps: [{ ...step, refused_key: told, fix: "key" }] });
      const { unmount } = render(<WorkflowRunsPage />);
      await userEvent.setup().click(await screen.findByRole("button", { expanded: false }));
      if (told) expect(await screen.findByTestId("refused-key")).toHaveTextContent("GitHub refused the key of me@example.com.Replace key");
      if (told) expect(screen.queryByText(error)).not.toBeInTheDocument();
      else {
        await screen.findByText(/^Run ID:/);
        expect(screen.getByText(error)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Replace key" })).not.toBeInTheDocument();
      }
      const link = screen.queryByRole("link", { name: "Open Environments" });
      if (told || !environment) expect(link).not.toBeInTheDocument();
      else expect(link).toHaveAttribute("href", "/integrations?picker=0#environments");
      unmount();
    }
  });

  it("an opened dry run says what it did with each step it did not carry out", async () => {
    listRuns.mockResolvedValue({ runs: [run({ run_id: "r-dry", dry_run: true })] });
    getRun.mockResolvedValue({
      ...run({ run_id: "r-dry", dry_run: true }),
      steps: [
        {
          step_key: "pause", node_id: "pause",
          status: "completed",
          has_output: true,
          withheld: { dry_run: true, withheld: "delay", skipped_delay_ms: 172_800_000 },
        },
        {
          step_key: "approve", node_id: "approve",
          status: "completed",
          has_output: true,
          withheld: { dry_run: true, withheld: "wait", skipped: "wait-for-event (dry run)" },
        },
        { step_key: "read", node_id: "read", status: "completed", has_output: true, withheld: null },
      ],
    });
    const user = userEvent.setup();
    render(<WorkflowRunsPage />);

    await user.click((await screen.findAllByRole("button", { expanded: false }))[0]!);

    expect(await screen.findByText(/^A dry run\. Reads run for real\./)).toBeInTheDocument();
    expect(screen.getAllByTestId("run-step-withheld").map((p) => p.textContent)).toEqual([
      "Wait skipped — 48h 0m",
      "Not waited for — a dry run does not pause for an event",
    ]);
    // Only the step that ran has an output to open; a withheld one has the sentence instead.
    expect(screen.getAllByRole("button", { name: /^Output of/ }).map((b) => b.getAttribute("aria-label"))).toEqual(["Output of read"]);
  });

  it("an opened waiting run says what it waits for: a Wait step its wake time, an approval the inbox", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-09T10:00:00.000Z"));
    listRuns.mockResolvedValue({
      runs: [run({ run_id: "r-sleep", status: "waiting" }), run({ run_id: "r-ask", status: "waiting" })],
    });
    getRun.mockImplementation(async (runId) => ({
      ...run({ run_id: runId, status: "waiting" }),
      steps: [],
      waiting:
        runId === `${ME}:r-sleep`
          ? { kind: "timer", until: "2026-10-12T09:30:00.000Z" }
          : { kind: "event", until: "2026-10-09T10:00:00.000Z" },
    }));
    const user = userEvent.setup();
    render(<WorkflowRunsPage />);
    const [sleeping, asking] = await screen.findAllByRole("button", { expanded: false });

    await user.click(sleeping!);
    expect((await screen.findByTestId("run-waiting")).textContent).toBe(
      "Waiting until Oct 12, 9:30 AM. Paused on a Wait step — it resumes on its own.",
    );
    expect(screen.queryByRole("link", { name: /approvals inbox/ })).not.toBeInTheDocument();

    await user.click(asking!);
    expect(await screen.findByRole("link", { name: "open the approvals inbox" })).toHaveAttribute(
      "href",
      "/approvals",
    );
    expect(screen.getByTestId("run-waiting").textContent).toBe(
      "Waiting for a decision. Paused on an approval step — open the approvals inbox.",
    );
  });

  it("a run parked on a timer and an approval at once says, on each step, what that step waits for", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-09T09:00:00.000Z"));
    listRuns.mockResolvedValue({ runs: [run({ run_id: "r-both", status: "waiting" })] });
    getRun.mockResolvedValue({
      ...run({ run_id: "r-both", status: "waiting" }),
      steps: [
        { step_key: "pause", node_id: "pause", status: "running", waiting: { kind: "timer", until: "2026-10-12T09:30:00.000Z" } },
        { step_key: "approve", node_id: "approve", status: "running", waiting: { kind: "event", until: "2026-10-09T10:00:00.000Z" } },
        { step_key: "fetch", node_id: "fetch", status: "completed", waiting: null },
      ],
      waiting: { kind: "event", until: "2026-10-09T10:00:00.000Z" },
    });
    const user = userEvent.setup();
    render(<WorkflowRunsPage />);

    await user.click((await screen.findAllByRole("button", { expanded: false }))[0]!);

    expect((await screen.findByTestId("run-waiting")).textContent).toBe(
      "Waiting for a decision. Paused on an approval step — open the approvals inbox.",
    );
    expect(screen.getAllByTestId("run-step-waiting").map((line) => line.textContent)).toEqual([
      "Waiting until Oct 12, 9:30 AM",
      "Waiting for a decision",
    ]);
  });

  it("a decision made but not yet taken reads who made it, never the inbox that no longer lists it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-09T09:00:00.000Z"));
    const decided = { kind: "decided" as const, until: "2026-10-09T10:00:00.000Z", decided_by: { id: "u-2", name: "Bo", email: null } };
    listRuns.mockResolvedValue({ runs: [run({ run_id: "r-decided", status: "waiting" })] });
    getRun.mockResolvedValue({
      ...run({ run_id: "r-decided", status: "waiting" }),
      steps: [{ step_key: "approve", node_id: "approve", status: "running", waiting: decided }],
      waiting: decided,
    });
    const user = userEvent.setup();
    render(<WorkflowRunsPage />);

    await user.click((await screen.findAllByRole("button", { expanded: false }))[0]!);

    expect((await screen.findByTestId("run-waiting")).textContent).toBe(
      "Decided by Bo — the run will continue shortly. ",
    );
    expect(screen.getAllByTestId("run-step-waiting").map((line) => line.textContent)).toEqual([
      "Decided by Bo — the run will continue shortly",
    ]);
    expect(screen.queryByRole("link", { name: /approvals inbox/ })).not.toBeInTheDocument();
  });

  it("a run whose approvals different members answered names each one on the step they answered", async () => {
    const decidedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    listRuns.mockResolvedValue({ runs: [run({ run_id: "r-two" })] });
    getRun.mockResolvedValue({
      ...run({ run_id: "r-two" }),
      decided_by: { id: "u-bo", name: "Bo Member", email: "bo@example.com" },
      decided_at: decidedAt,
      steps: [
        {
          step_key: "legal", node_id: "legal",
          status: "completed",
          decided_by: { id: "u-bo", name: "Bo Member", email: "bo@example.com" },
          decided_at: decidedAt,
        },
        {
          step_key: "finance", node_id: "finance",
          status: "completed",
          decided_by: { id: "u-ada", name: null, email: "ada@example.com" },
          decided_at: decidedAt,
        },
        { step_key: "audit", node_id: "audit", status: "completed", decided_by: { id: "u-gone", name: null, email: null } },
        { step_key: "notify", node_id: "notify", status: "completed", decided_by: null, decided_at: null },
      ],
    });
    const user = userEvent.setup();
    render(<WorkflowRunsPage />);

    await user.click((await screen.findAllByRole("button", { expanded: false }))[0]!);

    const lines = (await screen.findAllByTestId("run-step-decider")).map((line) => line.textContent);
    expect(lines).toEqual([
      "Resolved by Bo Member · 5m ago",
      "Resolved by ada@example.com · 5m ago",
      "Resolved by a teammate",
    ]);
    expect(screen.getAllByText(/^Resolved by/)).toHaveLength(3);
    expect(screen.queryByTestId("run-decider")).not.toBeInTheDocument();
  });

  it("a run decided before steps kept their own deciders names its last decider on the run", async () => {
    const bo = { id: "u-bo", name: "Bo Member", email: "bo@example.com" };
    const decidedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    listRuns.mockResolvedValue({ runs: [run({ run_id: "r-old" })] });
    getRun.mockResolvedValue({
      ...run({ run_id: "r-old" }),
      decided_by: bo,
      decided_at: decidedAt,
      unattributed_decision: { decided_by: bo, decided_at: decidedAt },
      steps: [
        { step_key: "legal", node_id: "legal", status: "completed", decided_by: null, decided_at: null },
        { step_key: "finance", node_id: "finance", status: "completed", decided_by: null, decided_at: null },
      ],
    });
    const user = userEvent.setup();
    render(<WorkflowRunsPage />);

    await user.click((await screen.findAllByRole("button", { expanded: false }))[0]!);

    expect((await screen.findByTestId("run-decider")).textContent).toBe("Resolved by Bo Member · 2h ago");
    expect(screen.queryAllByTestId("run-step-decider")).toHaveLength(0);
  });

  it("a decision no step holds is still named on the run beside the steps that are credited", async () => {
    const decidedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    listRuns.mockResolvedValue({ runs: [run({ run_id: "r-back" })] });
    getRun.mockResolvedValue({
      ...run({ run_id: "r-back" }),
      decided_by: null,
      decided_at: null,
      unattributed_decision: { decided_by: { id: "u-ada", name: "Ada Owner", email: null }, decided_at: decidedAt },
      steps: [
        {
          step_key: "legal", node_id: "legal",
          status: "completed",
          decided_by: { id: "u-bo", name: "Bo Member", email: null },
          decided_at: decidedAt,
        },
        { step_key: "finance", node_id: "finance", status: "completed", decided_by: null, decided_at: null },
      ],
    });
    const user = userEvent.setup();
    render(<WorkflowRunsPage />);

    await user.click((await screen.findAllByRole("button", { expanded: false }))[0]!);

    expect((await screen.findAllByTestId("run-step-decider")).map((l) => l.textContent)).toEqual([
      "Resolved by Bo Member · 5m ago",
    ]);
    expect(screen.getByTestId("run-decider").textContent).toBe("Resolved by Ada Owner · 5m ago");
  });

  describe("what a step returned", () => {
    const steps: api.RunStepInfo[] = [
      { step_key: "list", node_id: "list", name: "List the orders", status: "completed", has_output: true },
      { step_key: "late#error/ship", node_id: "ship", name: "Ship it", status: "completed", has_output: true },
      { step_key: "hold", node_id: "hold", name: null, status: "completed", has_output: false },
    ];
    const returned = (output: unknown, over: Partial<api.StepOutput> = {}): api.StepOutput => ({
      step_key: "list",
      output,
      output_preview: JSON.stringify(output),
      output_truncated: null,
      ...over,
    });
    const openRun = async () => {
      listRuns.mockResolvedValue({ runs: [run({ run_id: "r-1" })] });
      getRun.mockResolvedValue({ ...run({ run_id: "r-1" }), steps });
      const user = userEvent.setup();
      render(<WorkflowRunsPage />);
      await user.click((await screen.findAllByRole("button", { expanded: false }))[0]!);
      await screen.findByText("List the orders");
      return user;
    };
    const outputButton = (name: string) => screen.getByRole("button", { name: `Output of ${name}` });

    it("is left out of what the page keeps asking for, and read by the step's own key once it is opened", async () => {
      getStepOutput.mockResolvedValue(returned({ order: 2 }));
      const user = await openRun();
      expect(getRun.mock.calls).toEqual([[`${ME}:r-1`, { stepOutputs: false }]]);
      expect(getStepOutput).not.toHaveBeenCalled();
      // A step known by its name reads by it; one recorded without, by its id. Nothing to open where nothing was returned.
      expect(screen.getByText("hold")).toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: /^Output of/ })).toHaveLength(2);

      await user.click(outputButton("Ship it"));
      expect((await screen.findByRole("region", { name: "Output of Ship it" })).textContent).toBe('{\n  "order": 2\n}');
      expect(getStepOutput.mock.calls).toEqual([[`${ME}:r-1`, "late#error/ship"]]);
      expect(outputButton("Ship it")).toHaveAttribute("aria-expanded", "true");
      expect(outputButton("List the orders")).toHaveAttribute("aria-expanded", "false");

      await user.click(outputButton("Ship it"));
      expect(screen.queryByRole("region")).not.toBeInTheDocument();
    });

    it.each([
      ["a text as it is", "two\nlines", "two\nlines"],
      ["an empty text in quotes, so it shows", "", '""'],
      ["no", false, "false"],
    ])("reads %s", async (_, output, shown) => {
      getStepOutput.mockResolvedValue(returned(output));
      const user = await openRun();
      await user.click(outputButton("List the orders"));
      expect((await screen.findByRole("region")).textContent).toBe(shown);
    });

    it("too large to store, it shows its start and says so", async () => {
      getStepOutput.mockResolvedValue(
        returned({ truncated: true }, { output_preview: '"xxxx…', output_truncated: { size_chars: 20_002, max_chars: 16_000 } }),
      );
      const user = await openRun();
      await user.click(outputButton("List the orders"));
      expect((await screen.findByRole("region")).textContent).toBe('"xxxx…');
      expect(screen.getByTestId("run-step-output-truncated").textContent).toBe(
        "Output too large to store — 20,002 characters, cap 16,000. Showing the start of it.",
      );
    });

    it("that can't be loaded says why, and Retry loads it", async () => {
      getStepOutput.mockRejectedValueOnce(new Error("This run, or this step of it, is gone.")).mockResolvedValue(returned([1, 2]));
      const user = await openRun();
      await user.click(outputButton("List the orders"));
      expect((await screen.findByRole("alert")).textContent).toBe("This run, or this step of it, is gone.");
      await user.click(screen.getByRole("button", { name: "Retry" }));
      expect((await screen.findByRole("region")).textContent).toBe("[\n  1,\n  2\n]");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("a called workflow's link names the step that called it, says how it ended and leads to that run", async () => {
      listRuns.mockResolvedValue({ runs: [run({ run_id: "r-1" })] });
      const link = { workflow_id: "wf-2", workflow_name: "Refunds", status: "completed" };
      getRun.mockResolvedValue({
        ...run({ run_id: "r-1" }),
        steps: [],
        called_by: { ...link, run_id: "up", step_key: "node_9", step_name: "Refund it" },
        calls: [
          { ...link, run_id: "down", step_key: "node_4", step_name: "Ask the bank" },
          { ...link, run_id: "old", step_key: "node_5", step_name: null, status: "error" },
        ],
      });
      render(<WorkflowRunsPage />);
      await userEvent.setup().click((await screen.findAllByRole("button", { expanded: false }))[0]!);
      const links = await screen.findByTestId("sub-workflow-links");
      expect([...links.querySelectorAll("p")].map((p) => p.textContent)).toEqual([
        'Run by Refunds · step "Refund it"',
        '"Ask the bank" ran Refunds· Completed',
        '"node_5" ran Refunds· Failed',
      ]);
      expect(within(links).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["up", "down", "old"].map((id) => `/workflows/wf-2/runs?run=${id}`));
    });
  });

  describe("a failed run, opened", () => {
    const why = "Google refused the message: 2,000 emails is the most a day.";
    const openFailed = async (step_key: string) => {
      listRuns.mockResolvedValue({ runs: [run({ run_id: "r-1", status: "error", error: why })] });
      getRun.mockResolvedValue({
        ...run({ run_id: "r-1", status: "error", error: why }),
        loop_names: { each: "Each order" },
        steps: [{ step_key, node_id: "send", name: "Send the email", status: "error", error: why }],
      });
      render(<WorkflowRunsPage />);
      const row = (await screen.findAllByRole("button", { expanded: false }))[0]!;
      expect(within(row).getByText(why)).toBeInTheDocument();
      await userEvent.click(row);
      await screen.findByText(/^Run ID/);
      return row;
    };

    it("that a round of a loop ended says once, on top, which step it was, in which round, and why", async () => {
      const row = await openFailed("each#2000/send");
      expect(screen.getByTestId("run-stopped-by").textContent).toBe(`Send the email failed in round 2,001. ${why}`);
      expect(within(row).queryByText(why)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Each order, failed/ })).toHaveAttribute("aria-expanded", "false");
    });

    it("that a step outside a loop ended keeps the reason in its row and on the step", async () => {
      const row = await openFailed("send");
      expect(within(row).getByText(why)).toBeInTheDocument();
      expect(screen.getAllByText(why)).toHaveLength(2);
      expect(screen.queryByTestId("run-stopped-by")).not.toBeInTheDocument();
    });
  });

  describe("an opened run", () => {
    const STEPS = 'li[id^="run-"] ul > li';
    const answerOf = (id: string, status: api.RunStatus = "completed"): api.RunDetail => ({ ...run({ run_id: id, status }), steps: [{ step_key: `step of ${id}`, node_id: `step of ${id}`, status: "completed" }] });
    /** Opens the page on two runs; each request for a run is answered or refused by the test. */
    const open = async () => {
      const asked: { id: string; answer: (d: api.RunDetail) => void; refuse: (e: Error) => void }[] = [];
      listRuns.mockResolvedValue({ runs: [run({ run_id: "a" }), run({ run_id: "b" })] });
      getRun.mockImplementation((id) => new Promise((answer, refuse) => asked.push({ id, answer, refuse })));
      const { container } = render(<WorkflowRunsPage />);
      const [a, b] = await screen.findAllByRole("button", { expanded: false });
      return { asked, click: (which: "a" | "b") => userEvent.click(which === "a" ? a! : b!), steps: () => [...container.querySelectorAll(STEPS)].map((li) => li.textContent) };
    };

    it.each(["answered", "still loading"])("never shows the steps or the error of the run open before it, %s when it was left", async (left) => {
      const { asked, click, steps } = await open();
      const of = (which: "a" | "b") => asked.filter((q) => q.id === `${ME}:${which}`);
      for (const late of [
        (q: (typeof asked)[number]) => q.answer(answerOf("a")),
        (q: (typeof asked)[number]) => q.refuse(new Error("Run a is gone")),
      ]) {
        await click("a");
        if (left === "answered") await act(async () => of("a").at(-1)!.answer(answerOf("a")));
        await click("b");
        await act(async () => of("a").forEach(late));
        expect(screen.queryByText("Run a is gone")).not.toBeInTheDocument();
        expect(steps()).toEqual([]);
        await act(async () => of("b").forEach((q) => q.answer(answerOf("b"))));
        expect(steps()).toEqual(["step of b"]);
      }
    });

    it("shows a failure the run went on from in muted words, and only what ended a run in red", async () => {
      const { asked, click, steps } = await open();
      const step = (name: string, more: Partial<api.RunStepInfo>) => ({ step_key: name, node_id: name, name, status: "error", error: "The shop is closed", ...more });
      await click("a");
      await act(async () =>
        asked[0]!.answer({
          ...answerOf("a", "error"),
          error: "The shop is closed",
          steps: [step("Get price", { continued: true }), step("Look up", { continued: true, cut_off: true, error: "Cut off when the service restarted." }), step("Order", { continued: false })],
        }),
      );
      expect(steps()).toEqual(["Get priceFailed, and the run went on.The shop is closed", "Look upCut off when the service restarted.", "OrderThe shop is closed"]);
      const colours = (name: string) => [...screen.getByText(name).closest("li")!.querySelectorAll<HTMLElement>("p, span[title]")].map((said) => said.style.color);
      expect(new Set([...colours("Get price"), ...colours("Look up")])).toEqual(new Set(["var(--orchestr-ink-muted)"]));
      expect(new Set(colours("Order"))).toEqual(new Set(["var(--orchestr-danger)"]));
      const icon = (name: string) => screen.getByText(name).closest("li")!.querySelector("svg")!.innerHTML;
      expect(icon("Get price")).not.toBe(icon("Order"));
    });

    it("says why a run failed when the only step of that error is one it went on from", async () => {
      const { asked, click } = await open();
      await click("a");
      const handled = { step_key: "s", node_id: "s", name: "Get price", status: "error", error: "HTTP 500", continued: true };
      await act(async () => asked[0]!.answer({ ...answerOf("a", "error"), error: "HTTP 500", steps: [handled] }));
      expect(screen.getAllByText("HTTP 500").map((said) => said.style.color)).toEqual(["var(--orchestr-danger)", "var(--orchestr-ink-muted)"]);
    });

    it("is asked for once when it has ended", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
      const { asked, click, steps } = await open();
      await click("a");
      await act(async () => asked[0]!.answer(answerOf("a")));
      expect(steps()).toEqual(["step of a"]);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(asked).toHaveLength(1);
    });

    it("is asked for again while it goes on, each time after the last answer came, and no more once it has ended or is closed", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
      const { asked, click, steps } = await open();
      const later = () => act(() => vi.advanceTimersByTimeAsync(10_000));
      await click("a");
      await later();
      expect(asked).toHaveLength(1);
      await act(async () => asked[0]!.answer(answerOf("a", "running")));
      await later();
      expect(asked).toHaveLength(2);
      await act(async () => asked[1]!.refuse(new Error("offline")));
      await later();
      expect(asked).toHaveLength(3);
      expect(steps()).toEqual(["step of a"]);
      await act(async () => asked[2]!.answer(answerOf("a")));
      await later();
      expect(asked).toHaveLength(3);

      await click("b");
      await act(async () => asked[3]!.answer(answerOf("b", "running")));
      await click("b");
      await later();
      expect(asked).toHaveLength(4);
    });

    const refused = (refusal: api.AgainOffer["refusal"]): api.AgainOffer => ({
      ...{ refusal, at_work: refusal === "at_work" ? ["Ask the warehouse"] : [], versions: [], done: [], failed: [], from: null },
      ...{ unsure: [], called: [], agents: [], other_account: [] },
    });

    it("says so where it can't be read whether it can be run again, until it can", async () => {
      getRunAgainOffer.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(refused("called"));
      const { asked, click } = await open();
      await click("a");
      await act(async () => asked[0]!.answer(answerOf("a", "error")));
      expect(await screen.findByText(/^Couldn't check whether this can run again\./)).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(await screen.findByText("Another workflow called this run: run that one again.")).toBeInTheDocument();
      expect(screen.queryByText(/^Couldn't check/)).not.toBeInTheDocument();
    });

    it("that is still at work when it is checked again is asked about until it has ended", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
      getRunAgainOffer.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(refused("at_work")).mockResolvedValue(refused("called"));
      const { asked, click } = await open();
      await click("a");
      await act(async () => asked[0]!.answer(answerOf("a", "cancelled")));
      await userEvent.click(await screen.findByRole("button", { name: "Check again" }));
      expect(await screen.findByText('"Ask the warehouse" is still working. Once it is done, you can run this again.')).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.queryByText(/is still working/)).not.toBeInTheDocument();
      expect(screen.getByText("Another workflow called this run: run that one again.")).toBeInTheDocument();
      expect(getRunAgainOffer).toHaveBeenCalledTimes(3);
    });

    it("whose button was pressed as another was opened leaves that one its own", async () => {
      const version = { version_id: "v1", version_number: 1, live: true, in_the_way: null, variables: [], cannot_start: null };
      const offer = { ...refused(null), versions: [{ ...version, goes_on: { changed: [], added: [], gone: [], asked_again: [] } }] };
      let late = (_: api.AgainOffer) => {};
      getRunAgainOffer.mockResolvedValueOnce(offer).mockReturnValueOnce(new Promise((resolve) => (late = resolve))).mockResolvedValue(refused("called"));
      const { asked, click } = await open();
      await click("a");
      await act(async () => asked[0]!.answer(answerOf("a", "error")));
      await userEvent.click(await screen.findByRole("button", { name: "Run again" }));
      await click("b");
      await act(async () => asked[1]!.answer(answerOf("b", "error")));
      await screen.findByText("Another workflow called this run: run that one again.");
      await act(async () => late(offer));
      expect(screen.queryByRole("button", { name: "Run again" })).not.toBeInTheDocument();
    });

    it("has the button after the way to a new key, where a refused one ended it, and else before its steps", async () => {
      const version = { version_id: "v1", version_number: 1, live: true, in_the_way: null, variables: [], cannot_start: null };
      getRunAgainOffer.mockResolvedValue({ ...refused(null), versions: [{ ...version, goes_on: { changed: [], added: [], gone: [], asked_again: [] } }] });
      const { asked, click } = await open();
      const key: api.RefusedKey = { connection_id: "c1", key_revision: 0, app: "GitHub", account: "me@example.com", trouble: "refused", replaced: false, note: null };
      const endedBy = (step: Partial<api.RunStepInfo>) => {
        const run = answerOf("a", "error");
        return { ...run, steps: [{ ...run.steps[0]!, status: "error", error: "It stopped here", ...step }] };
      };
      const isBefore = (one: HTMLElement, other: HTMLElement) => (one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      await click("a");
      await act(async () => asked[0]!.answer(endedBy({ fix: "key", refused_key: key })));
      const button = await screen.findByRole("button", { name: "Run again" });
      const newKey = screen.getByRole("button", { name: "Replace key" });
      expect(isBefore(newKey, button)).toBe(true);
      expect([newKey.dataset.variant, button.dataset.variant]).toEqual(["secondary", "ghost"]);
      act(() => announceNewKey("c1", 1));
      expect(screen.queryByRole("button", { name: "Replace key" })).not.toBeInTheDocument();
      expect(button.dataset.variant).toBe("secondary");
      act(() => useNewKeys.setState({}, true));

      await click("a");
      await click("a");
      await act(async () => asked[1]!.answer(endedBy({ fix: "key", refused_key: { ...key, replaced: true } })));
      expect(isBefore(await screen.findByText(/It has been replaced since\./), await screen.findByRole("button", { name: "Run again" }))).toBe(true);

      await click("a");
      await click("a");
      await act(async () => asked[2]!.answer(endedBy({})));
      expect(isBefore(await screen.findByRole("button", { name: "Run again" }), screen.getByText("It stopped here"))).toBe(true);
    });

    it("whose step is still at work isn't asked about any more once it is closed", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
      getRunAgainOffer.mockResolvedValue(refused("at_work"));
      const { asked, click } = await open();
      await click("a");
      await act(async () => asked[0]!.answer(answerOf("a", "cancelled")));
      await screen.findByText('"Ask the warehouse" is still working. Once it is done, you can run this again.');
      const count = getRunAgainOffer.mock.calls.length;
      await click("a");
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(getRunAgainOffer).toHaveBeenCalledTimes(count);
    });

    it("that was cancelled gets its button once the step still at work has ended, and shows that step's end", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
      const version = { version_id: "v1", version_number: 1, live: true, in_the_way: null, variables: [], cannot_start: null };
      const offer = { ...refused(null), versions: [{ ...version, goes_on: { changed: [], added: [], gone: [], asked_again: [] } }] };
      getRunAgainOffer.mockResolvedValueOnce(refused("at_work")).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(offer);
      const { asked, click, steps } = await open();
      const later = () => act(() => vi.advanceTimersByTimeAsync(10_000));
      await click("a");
      await act(async () => asked[0]!.answer(answerOf("a", "cancelled")));
      expect(await screen.findByText('"Ask the warehouse" is still working. Once it is done, you can run this again.')).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Run again" })).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(3_500));
      expect(getRunAgainOffer).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/^"Ask the warehouse" is still working/)).toBeInTheDocument();
      await later();
      const ended = answerOf("a", "cancelled");
      await waitFor(() => expect(asked).toHaveLength(2));
      await act(async () => asked[1]!.answer({ ...ended, steps: [{ ...ended.steps[0]!, node_id: "ended" }] }));
      expect(screen.getByRole("button", { name: "Run again" })).toBeInTheDocument();
      expect(steps()).toEqual(["ended"]);
      const count = getRunAgainOffer.mock.calls.length;
      await later();
      expect(getRunAgainOffer).toHaveBeenCalledTimes(count);
      expect(asked).toHaveLength(2);
    });

    it("is asked for again after a cancel until the step that was under way has closed, though not for ever", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
      const { asked, click } = await open();
      const later = () => act(() => vi.advanceTimersByTimeAsync(10_000));
      const cancelled = (id: string, step: Partial<api.RunStepInfo>) => ({ ...answerOf(id, "cancelled"), steps: [{ step_key: "s", node_id: "s", status: "running", ...step }] });
      await click("a");
      await act(async () => asked[0]!.answer(cancelled("a", {})));
      await later();
      expect(asked).toHaveLength(2);
      await act(async () => asked[1]!.answer(cancelled("a", { status: "error", cancelled: true, error: "Cancelled before it finished" })));
      expect(screen.getByText("Cancelled", { selector: "div" })).toBeInTheDocument();
      await later();
      expect(asked).toHaveLength(2);

      getRun.mockResolvedValue(cancelled("b", {}));
      getRun.mockClear();
      await click("b");
      await act(() => vi.advanceTimersByTimeAsync(600_000));
      expect(getRun).toHaveBeenCalledTimes(21);
    });
  });
});

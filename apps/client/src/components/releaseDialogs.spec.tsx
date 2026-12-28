import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import type { AccountGap, EnvironmentReadiness, EnvironmentSlot, MissingVariable, VersionAccount } from "@/api/environments";
import PromoteDialog from "@/components/PromoteDialog";
import PublishDialog from "@/components/PublishDialog";
import { READINESS_WAIT_MS } from "@/lib/useReadiness";
import { toast } from "@/lib/toast";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/components/DiffView", () => ({ default: () => null }));
vi.mock("@/components/ConnectAppButton", () => ({
  default: ({ appName, onConnected }: { appName: string; onConnected: (id: string) => void }) => (
    <button type="button" onClick={() => onConnected("new")}>
      Connect {appName}
    </button>
  ),
}));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  promoteToEnvironment: vi.fn(),
  publishWorkflow: vi.fn(),
}));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  listEnvironments: vi.fn(),
  getEnvironmentReadiness: vi.fn(),
}));

const ask = vi.mocked(envApi.getEnvironmentReadiness);
const onClose = vi.fn();
const noSlack: AccountGap = {
  app: "slack",
  reason: "empty_slot",
  why: 'production has no Slack account yet, so "Post to sales" can\'t run there.',
};
const account = (id: string, email: string, over: Partial<api.Connection> = {}): api.Connection => ({
  id,
  provider: "slack",
  display_name: null,
  auth_type: "managed",
  status: "active",
  account: { subject: "user", id: null, email, name: null, handle: null },
  created_at: "2026-12-20T10:00:00.000Z",
  ...over,
});
const [sara, team] = [account("sara", "sara@acme.com"), account("team", "team@acme.com")];
const slack = (over: Partial<VersionAccount> = {}): VersionAccount => ({
  app: "slack",
  slot: null,
  why: noSlack.why,
  choices: [],
  chosen: null,
  steps_differ: false,
  own_credentials: false,
  other_workflows: 0,
  ...over,
});
const slot = (app: string, label: string): EnvironmentSlot => ({
  app,
  connection_id: `set-${app}`,
  account_label: label,
  owner_user_id: "u-2",
  owner_label: "lea@acme.com",
  status: "active",
  status_reason: null,
  connected_at: "2026-12-01T10:00:00.000Z",
});
const sheetsSet = slack({ app: "google-sheets", slot: slot("google-sheets", "books@acme.com"), why: null });
const channel: MissingVariable = { name: "channel", node_id: "post", node_name: "Post to sales", exists: true };
const answer = (over: Partial<EnvironmentReadiness> = {}): EnvironmentReadiness => ({
  environment: { id: "env-prod", name: "production" },
  version_id: "v-3",
  version_number: 3,
  refusal: null,
  accounts_missing: [],
  variables_missing: [],
  code_steps_with_variables: [],
  accounts: [],
  may_assign: true,
  shared: false,
  ...over,
});

const promote = (byName = false) => (
  <PromoteDialog
    workflowId="wf-1"
    environment={{ id: "env-prod", name: "production" }}
    targetVersion={3}
    targetVersionId="v-3"
    currentVersion={null}
    onClose={onClose}
    onPromoted={vi.fn()}
    onNotFound={vi.fn()}
    byName={byName}
  />
);
const publish = (
  <PublishDialog
    workflowId="wf-1"
    liveVersion={null}
    latestVersion={3}
    latestVersionId="v-3"
    onClose={onClose}
    onPublished={vi.fn()}
  />
);

beforeEach(() => {
  vi.clearAllMocks();
  ask.mockReset().mockResolvedValue(answer());
  vi.mocked(envApi.listEnvironments).mockResolvedValue({
    environments: [
      { id: "env-staging", name: "staging", is_prod: false },
      { id: "env-prod", name: "production", is_prod: true },
    ] as envApi.Environment[],
  });
});

describe.each([
  { dialog: "PromoteDialog", shown: promote(), press: "Promote to production", send: vi.mocked(api.promoteToEnvironment), failed: "Couldn't promote to production" },
  { dialog: "PublishDialog", shown: publish, press: "Publish v3", send: vi.mocked(api.publishWorkflow), failed: "Couldn't publish" },
])("$dialog says what is missing before the press", ({ shown, press, send, failed }) => {
  const button = () => screen.getByRole("button", { name: press });
  const comeBack = () => fireEvent.focus(window);
  const sum = { node_id: "sum", node_name: "Sum" };
  const asked = (times: number) => waitFor(() => expect(ask).toHaveBeenCalledTimes(times));

  it("opens at once with its button held, reading Checking…, and frees it with focus on it once nothing is missing", async () => {
    const held = Promise.withResolvers<EnvironmentReadiness>();
    ask.mockReturnValue(held.promise);
    render(shown);

    expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();
    await asked(1);
    expect(ask).toHaveBeenCalledWith("wf-1", "env-prod", "v-3");
    await act(async () => held.resolve(answer()));
    expect(button()).toBeEnabled();
    expect(button()).toHaveFocus();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["Cancel", () => fireEvent.click(screen.getByRole("button", { name: "Cancel" }))],
    ["Escape", () => fireEvent.keyDown(document.activeElement!, { key: "Escape" })],
  ])("closes by %s while it is still asking", async (_, leave) => {
    ask.mockReturnValue(new Promise(() => undefined));
    render(shown);
    await asked(1);
    leave();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ["an account only another page can set", { accounts_missing: [noSlack], accounts: [slack({ own_credentials: true })] }],
    ["a variable", { variables_missing: [channel] }],
  ])("holds the button for %s alone", async (_, missing) => {
    ask.mockResolvedValue(answer(missing));
    render(shown);
    await screen.findByRole("alert");
    expect(button()).toBeDisabled();
  });

  it("names every account it can't set itself and every variable missing there, each with where to set it in a new tab, and holds the button", async () => {
    ask.mockResolvedValue(answer({ accounts_missing: [noSlack], accounts: [slack({ own_credentials: true })], variables_missing: [channel] }));
    render(shown);

    const lines = within(await screen.findByRole("alert")).getAllByRole("listitem");
    expect(lines.map((line) => line.textContent)).toEqual([
      'production has no Slack account yet, so "Post to sales" can\'t run there. Assign one in Environments',
      'production has no value for channel, which "Post to sales" uses. Set it in Variables',
    ]);
    const links = lines.map((line) => within(line).getByRole("link"));
    expect(links.map((link) => [link.getAttribute("href"), link.getAttribute("target")])).toEqual([
      ["/integrations?picker=0#environments", "_blank"],
      ["/integrations?picker=0#variables", "_blank"],
    ]);
    expect(button()).toBeDisabled();
  });

  it.each([
    ["gets focus back", () => fireEvent.focus(window)],
    ["is shown again, as on a phone", () => fireEvent(document, new Event("visibilitychange"))],
  ])("asks again when this tab %s, and frees the button once it is set", async (_, back) => {
    ask.mockResolvedValueOnce(answer({ variables_missing: [channel] }));
    render(shown);
    await screen.findByRole("alert");

    back();
    await waitFor(() => expect(button()).toBeEnabled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the later answer when an earlier one comes after it", async () => {
    const [early, late] = [Promise.withResolvers<EnvironmentReadiness>(), Promise.withResolvers<EnvironmentReadiness>()];
    ask.mockReturnValueOnce(early.promise).mockReturnValueOnce(late.promise);
    render(shown);
    await asked(1);
    comeBack();
    await asked(2);

    await act(async () => late.resolve(answer()));
    await act(async () => early.resolve(answer({ variables_missing: [channel] })));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(button()).toBeEnabled();
  });

  it("leaves it to the service when the question fails", async () => {
    ask.mockRejectedValue(new Error("Couldn't reach the server"));
    render(shown);
    await waitFor(() => expect(button()).toBeEnabled());
  });

  it("doesn't lock its button on what was missing when asking again fails", async () => {
    ask.mockResolvedValueOnce(answer({ variables_missing: [channel] })).mockRejectedValue(new Error("Couldn't reach the server"));
    render(shown);
    await screen.findByRole("alert");
    expect(button()).toBeDisabled();

    comeBack();
    await waitFor(() => expect(button()).toBeEnabled());
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("names the Code steps nobody could check, and holds its button for none of them", async () => {
    ask.mockResolvedValue(answer({ code_steps_with_variables: [sum] }));
    render(shown);
    expect(await screen.findByText('Code steps aren\'t checked. "Sum" reads variables, and fails if one has no value in production.')).toBeInTheDocument();
    expect(button()).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("waits five seconds and no longer, and still shows an answer that comes after them", async () => {
    vi.useFakeTimers();
    try {
      const slow = Promise.withResolvers<EnvironmentReadiness>();
      ask.mockReturnValue(slow.promise);
      render(shown);
      await act(() => vi.advanceTimersByTimeAsync(READINESS_WAIT_MS - 1));
      expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(button()).toBeEnabled();

      await act(async () => slow.resolve(answer({ variables_missing: [channel] })));
      expect(screen.getByRole("alert")).toHaveTextContent("production has no value for channel");
      expect(button()).toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a refusal on the press in the dialog until the next answer, with no toast", async () => {
    const next = Promise.withResolvers<EnvironmentReadiness>();
    ask.mockResolvedValueOnce(answer()).mockReturnValue(next.promise);
    const detail = 'production has no value for the variable "channel", which "Post to sales" uses';
    send.mockRejectedValue(new api.ApiError(detail, 409, "variables_not_set", { detail }));
    render(shown);
    await waitFor(() => expect(button()).toBeEnabled());

    fireEvent.click(button());
    expect(await screen.findByRole("alert")).toHaveTextContent(`${detail}. Open Variables`);
    expect(toast.error).not.toHaveBeenCalled();
    expect(button()).toBeEnabled();

    await act(async () => next.resolve(answer({ variables_missing: [channel] })));
    expect(screen.getByRole("alert")).toHaveTextContent('production has no value for channel, which "Post to sales" uses. Set it in Variables');
    expect(button()).toBeDisabled();
  });

  it("says an account refused on the press the same way", async () => {
    ask.mockResolvedValueOnce(answer({ code_steps_with_variables: [sum] })).mockReturnValue(new Promise(() => undefined));
    const detail = "The service's own sentence about every account.";
    send.mockRejectedValue(new api.ApiError(detail, 428, "environment_slots_empty", { detail }));
    render(shown);
    await waitFor(() => expect(button()).toBeEnabled());

    fireEvent.click(button());
    expect(await screen.findByRole("alert")).toHaveTextContent(`${detail} Open Environments`);
    expect(screen.getByText(/^Code steps aren't checked\./)).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps any other failure a toast", async () => {
    send.mockRejectedValue(new api.ApiError("Service unavailable", 503));
    render(shown);
    await waitFor(() => expect(button()).toBeEnabled());
    fireEvent.click(button());
    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(failed, "Service unavailable"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    [
      "an account there is that can't serve, in the service's words",
      {
        accounts_missing: [{ app: "gmail", reason: "inactive_slot", why: 'The Gmail account for production no longer works, so "Send" can\'t run there.' }],
        accounts: [slack({ app: "gmail", slot: slot("gmail", "old@acme.com"), own_credentials: true })],
      },
      'The Gmail account for production no longer works, so "Send" can\'t run there. Assign another in Environments',
    ],
    [
      "a variable the workspace doesn't have",
      { variables_missing: [{ ...channel, name: "chanel", exists: false }] },
      'This workspace has no variable chanel, which "Post to sales" uses. Add it in Variables',
    ],
  ])("names %s", async (_, missing, words) => {
    ask.mockResolvedValue(answer(missing));
    render(shown);
    expect((await screen.findByRole("alert")).textContent).toBe(words);
  });
});

describe.each([
  {
    dialog: "PromoteDialog",
    shown: promote(),
    press: "Promote to production",
    send: vi.mocked(api.promoteToEnvironment),
    heading: "production runs as",
    yours: "All your workflows in production use",
    everyones: "Everyone's workflows in production will use",
    asOne: "In production, they all run as one.",
  },
  {
    dialog: "PublishDialog",
    shown: publish,
    press: "Publish v3",
    send: vi.mocked(api.publishWorkflow),
    heading: "When live, it runs as",
    yours: "All your live workflows use",
    everyones: "Everyone's live workflows will use",
    asOne: "Live, they all run as one.",
  },
])("$dialog sets the accounts it releases with", ({ shown, press, send, heading, yours, everyones, asOne }) => {
  const button = () => screen.getByRole("button", { name: press });
  const rows = async () => within(await screen.findByRole("region", { name: heading }));
  const openWith = async (accounts: VersionAccount[], over: Partial<EnvironmentReadiness> = {}) => {
    ask.mockResolvedValue(answer({ accounts, accounts_missing: [noSlack], ...over }));
    render(shown);
    return rows();
  };
  const sentAccounts = () => send.mock.calls.map((call) => call.at(-1));

  it("has the only account chosen, says what it reaches, and sends it with the release in one press", async () => {
    send.mockReturnValue(new Promise(() => undefined) as never);
    const shows = await openWith([slack({ choices: [sara], chosen: "sara" })]);

    expect(shows.getByText("sara@acme.com")).toBeInTheDocument();
    expect(shows.queryByRole("combobox")).not.toBeInTheDocument();
    expect(shows.getByText(`${yours} this Slack account.`)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(button());
    expect(sentAccounts()).toEqual([[{ app: "slack", connection_id: "sara", replaces: null }]]);
  });

  it("waits for a pick among several, choosing none itself", async () => {
    send.mockReturnValue(new Promise(() => undefined) as never);
    const shows = await openWith([slack({ choices: [sara, team] })]);
    const list = shows.getByRole("combobox", { name: "Slack account" });

    expect(list).toHaveDisplayValue("Pick an account");
    expect(button()).toBeDisabled();
    fireEvent.change(list, { target: { value: "team" } });
    expect(list).toHaveDisplayValue("team@acme.com");
    expect(shows.queryByRole("option", { name: "Pick an account" })).not.toBeInTheDocument();
    fireEvent.click(button());
    expect(list).toBeDisabled();
    expect(sentAccounts()).toEqual([[{ app: "slack", connection_id: "team", replaces: null }]]);
  });

  it("starts with the one the steps name, which stays yours to change", async () => {
    const shows = await openWith([slack({ choices: [sara, team], chosen: "team" })]);
    expect(shows.getByRole("combobox", { name: "Slack account" })).toHaveDisplayValue("team@acme.com");
    expect(button()).toBeEnabled();
  });

  it("says that one account serves them all where the steps name different ones", async () => {
    const shows = await openWith([slack({ choices: [sara, team], steps_differ: true })]);
    expect(shows.getByText(`Your steps use different Slack accounts. ${asOne} Pick it.`)).toBeInTheDocument();
    expect(button()).toBeDisabled();
    fireEvent.change(shows.getByRole("combobox"), { target: { value: "team" } });
    expect(shows.getByText(`Your steps use different Slack accounts. ${asOne}`)).toBeInTheDocument();
  });

  it("connects one where there is none, asks again, and is ready with it", async () => {
    send.mockReturnValue(new Promise(() => undefined) as never);
    const shows = await openWith([slack()]);
    expect(button()).toBeDisabled();

    ask.mockResolvedValue(answer({ accounts: [slack({ choices: [sara, account("new", "new@acme.com")] })] }));
    const connect = shows.getByRole("button", { name: "Connect Slack" });
    connect.focus();
    fireEvent.click(connect);
    await waitFor(() => expect(button()).toBeEnabled());
    // The button that had the focus is gone.
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    expect(shows.getByRole("combobox", { name: "Slack account" })).toHaveDisplayValue("new@acme.com");
    fireEvent.click(button());
    expect(sentAccounts()).toEqual([[{ app: "slack", connection_id: "new", replaces: null }]]);
  });

  it("shows one that is set and works, with no way to change it, and sends nothing for it", async () => {
    send.mockReturnValue(new Promise(() => undefined) as never);
    const shows = await openWith([sheetsSet, slack({ choices: [sara], chosen: "sara" })]);
    const [sheets] = shows.getAllByRole("listitem");

    expect(sheets).toHaveTextContent("Sheetsbooks@acme.comalready set");
    expect(within(sheets).queryByRole("combobox")).not.toBeInTheDocument();
    expect(within(sheets).queryByRole("button")).not.toBeInTheDocument();
    expect(shows.getByText(`${yours} this Slack account.`)).toBeInTheDocument();
    fireEvent.click(button());
    expect(sentAccounts()).toEqual([[{ app: "slack", connection_id: "sara", replaces: null }]]);
  });

  it("says nothing of other workflows where everything is set already", async () => {
    const shows = await openWith([sheetsSet], { accounts_missing: [] });
    expect(shows.queryByText(/workflows/)).not.toBeInTheDocument();
    expect(button()).toBeEnabled();
  });

  describe("in the place of one that is set", () => {
    const says = (shows: Awaited<ReturnType<typeof openWith>>) => shows.getByRole("listitem").querySelector("p")?.textContent;
    const ended = (over: Partial<VersionAccount>) =>
      slack({ slot: { ...slot("slack", "old@acme.com"), status: "expired" }, why: "It no longer works.", choices: [sara], chosen: "sara", ...over });
    const unfit = (over: Partial<VersionAccount>) =>
      slack({ slot: slot("slack", "old@acme.com"), why: "It can't run this.", choices: [sara], chosen: "sara", ...over });
    const refusal = {
      steps: [
        { node_id: "remind", node_name: "Remind me", app: "slack", reason: "needs_managed_slot" },
        { node_id: "write", node_name: "Write it down", app: "notion", reason: "empty_slot" },
      ],
      triggers: [],
    } as unknown as EnvironmentReadiness["refusal"];

    it.each([
      [0, ""],
      [1, ", also for 1 other workflow"],
      [3, ", also for 3 other workflows"],
    ])("names the one that no longer works and the one that takes its place, with %i others on it", async (other_workflows, others) => {
      send.mockReturnValue(new Promise(() => undefined) as never);
      const shows = await openWith([ended({ other_workflows })]);

      expect(says(shows)).toBe(`old@acme.com no longer works. sara@acme.com takes its place${others}.`);
      expect(shows.queryByText(new RegExp(yours))).not.toBeInTheDocument();
      fireEvent.click(button());
      expect(sentAccounts()).toEqual([[{ app: "slack", connection_id: "sara", replaces: "set-slack" }]]);
    });

    it("speaks of the one you pick until it is picked, and of the one you connect where there is none", async () => {
      const shows = await openWith([ended({ choices: [sara, team], chosen: null, other_workflows: 3 })]);
      expect(says(shows)).toBe("old@acme.com no longer works. The one you pick takes its place, also for 3 other workflows.");
      fireEvent.change(shows.getByRole("combobox"), { target: { value: "team" } });
      expect(says(shows)).toBe("old@acme.com no longer works. team@acme.com takes its place, also for 3 other workflows.");
    });

    it("speaks of the one you connect where you have none", async () => {
      const shows = await openWith([ended({ choices: [], chosen: null })]);
      expect(says(shows)).toBe("old@acme.com no longer works. The one you connect takes its place.");
    });

    it("names both where the one that is set works, but can't run it, and nobody else uses it", async () => {
      send.mockReturnValue(new Promise(() => undefined) as never);
      const shows = await openWith([unfit({})], { refusal });
      expect(says(shows)).toBe("old@acme.com can't run “Remind me”: it needs a one-click account. sara@acme.com takes its place.");
      fireEvent.click(button());
      expect(sentAccounts()).toEqual([[{ app: "slack", connection_id: "sara", replaces: "set-slack" }]]);
    });

    it.each([
      [1, "1 other workflow runs"],
      [3, "3 other workflows run"],
    ])("offers nothing in its place where %i others run on it, says where to change it, and holds the button", async (other_workflows, others) => {
      const shows = await openWith([unfit({ choices: [], chosen: null, other_workflows, own_credentials: true })], { refusal });
      expect(says(shows)).toBe(`old@acme.com can't run “Remind me”: it needs a one-click account. ${others} on old@acme.com. Change it under Environments.`);
      const link = shows.getByRole("link", { name: "Environments" });
      expect([link.getAttribute("href"), link.getAttribute("target")]).toEqual(["/integrations?picker=0#environments", "_blank"]);
      expect(shows.queryByRole("combobox")).not.toBeInTheDocument();
      expect(shows.queryByRole("button", { name: /Connect/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(button()).toBeDisabled();
    });

    it("says after a press only that it changed, where others went live on it meanwhile and the row says so", async () => {
      const shows = await openWith([unfit({})], { refusal });
      send.mockRejectedValue(new api.ApiError("1 other workflow runs on it", 409, "environment_account_in_use", {}));
      ask.mockResolvedValue(answer({ accounts: [unfit({ choices: [], chosen: null, other_workflows: 1 })], refusal }));

      fireEvent.click(button());
      expect(await shows.findByRole("link", { name: "Environments" })).toBeInTheDocument();
      expect(says(shows)).toBe("old@acme.com can't run “Remind me”: it needs a one-click account. 1 other workflow runs on old@acme.com. Change it under Environments.");
      expect(screen.getByRole("alert")).toHaveTextContent(/^This changed while the window was open, so nothing went live\.$/);
      expect(button()).toBeDisabled();
    });

    it.each([
      ["needs_own_credentials_slot", 0, "old@acme.com can't run “New message” and “Remind me”: they need an account with its own credentials. sara@acme.com takes its place."],
      ["another_reason", 0, "old@acme.com can't run “New message” and “Remind me”. sara@acme.com takes its place."],
      ["another_reason", 2, "old@acme.com can't run “New message” and “Remind me”, and 2 other workflows run on it. Change it under Environments."],
    ])("says why only where it knows: %s, with %i others on it", async (reason, other_workflows, words) => {
      const gap = (node_name: string) => ({ node_id: node_name, node_name, app: "slack", reason });
      const both = { steps: [gap("Remind me")], triggers: [gap("New message")] } as unknown as EnvironmentReadiness["refusal"];
      const mine = other_workflows > 0 ? { choices: [], chosen: null } : {};
      expect(says(await openWith([unfit({ ...mine, other_workflows })], { refusal: both }))).toBe(words);
    });

    it("tells the old one from a new one of the same name by when they were connected", async () => {
      const shows = await openWith([ended({ choices: [account("again", "old@acme.com")], chosen: "again" })]);
      expect(says(shows)).toMatch(/^old@acme\.com from Dec 1, \d\d:00 no longer works\. old@acme\.com from Dec 20, \d\d:00 takes its place\.$/);
    });

    it("says to someone who may not set one why, and how many use it", async () => {
      const shows = await openWith([unfit({ choices: [], chosen: null, other_workflows: 1 })], { may_assign: false, refusal });
      expect(shows.getByText("doesn't fit")).toBeInTheDocument();
      expect(says(shows)).toBe("It can't run this. 1 other workflow there uses it too.");
      expect(shows.getByText("An owner or admin picks this one.")).toBeInTheDocument();
    });
  });

  it("says that other people's workflows run on it too, only where there are other people", async () => {
    const shows = await openWith([slack({ choices: [sara], chosen: "sara" })], { shared: true });
    expect(shows.getByText(`${everyones} this Slack account, not only yours.`)).toBeInTheDocument();
    expect(shows.queryByText(new RegExp(yours))).not.toBeInTheDocument();
  });

  it("tells someone who may not set them who does, and offers nothing to press", async () => {
    const shows = await openWith([slack(), slack({ app: "notion" })], { may_assign: false });
    expect(shows.getByText("An owner or admin picks these.")).toBeInTheDocument();
    expect(shows.queryByRole("button")).not.toBeInTheDocument();
    expect(shows.queryByRole("combobox")).not.toBeInTheDocument();
    expect(button()).toBeDisabled();
  });

  it("says of one without a name that stands alone that it is when it was connected", async () => {
    const nameless = account("a", "", { account: null, created_at: "2026-12-28T10:04:05.000Z" });
    const unnamed = { ...slot("notion", "notion"), connected_at: "2026-12-27T09:30:00.000Z" };
    const shows = await openWith([slack({ choices: [nameless], chosen: "a" }), slack({ app: "notion", slot: unnamed, why: null })]);
    expect(shows.getByText(/^connected Dec 28, \d\d:04$/)).toBeInTheDocument();
    expect(shows.getByText(/^connected Dec 27, \d\d:30$/)).toBeInTheDocument();
  });

  it("tells accounts of one name, or of none, apart by when they were connected, to the second only where the minute is the same", async () => {
    const twin = account("twin", "sara@acme.com", { created_at: "2026-12-02T10:00:00.000Z" });
    const nameless = (id: string, created_at: string) => account(id, "", { account: null, created_at });
    const shows = await openWith([
      slack({ choices: [sara, twin, nameless("a", "2026-12-28T10:04:05.000Z"), nameless("b", "2026-12-28T10:04:41.000Z"), nameless("c", "2026-12-28T10:07:00.000Z")] }),
    ]);
    expect(shows.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Pick an account",
      expect.stringMatching(/^sara@acme\.com, Dec 20, \d\d:00$/),
      expect.stringMatching(/^sara@acme\.com, Dec 2, \d\d:00$/),
      expect.stringMatching(/^Dec 28, \d\d:04:05$/),
      expect.stringMatching(/^Dec 28, \d\d:04:41$/),
      expect.stringMatching(/^Dec 28, \d\d:07$/),
    ]);
  });

  it.each([
    ["environment_account_changed", "Somebody just changed the Slack account. Look again, then publish."],
    ["environment_account_in_use", "1 other workflow runs on the Slack account production has now, so nothing was changed. Change it under Integrations → Environments."],
    ["environment_account_works", "production already has a Slack account that works, so nothing was changed. Look again, then publish."],
  ])("keeps saying what the service refused with %s, beside what is set now", async (code, detail) => {
    const shows = await openWith([slack({ choices: [sara], chosen: "sara" })]);
    send.mockRejectedValue(new api.ApiError(detail, 409, code, { detail }));
    ask.mockResolvedValue(answer({ accounts: [slack({ slot: slot("slack", "lea@acme.com"), why: null })] }));

    fireEvent.click(button());
    expect(await shows.findByText("already set")).toBeInTheDocument();
    expect(shows.getByText("lea@acme.com")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(detail);
    expect(within(screen.getByRole("alert")).queryByRole("link")).not.toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
    expect(button()).toBeEnabled();
  });
});

it("asks nothing about a workflow from before workspaces, whose promote goes by the environment's name", () => {
  render(promote(true));
  expect(screen.getByRole("button", { name: "Promote to production" })).toBeEnabled();
  expect(ask).not.toHaveBeenCalled();
});

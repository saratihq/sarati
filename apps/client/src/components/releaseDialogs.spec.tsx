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
  { dialog: "PromoteDialog", shown: promote(), press: "Promote to production", send: vi.mocked(api.promoteToEnvironment) },
  { dialog: "PublishDialog", shown: publish, press: "Publish v3", send: vi.mocked(api.publishWorkflow) },
])("$dialog sets the accounts it releases with", ({ shown, press, send }) => {
  const button = () => screen.getByRole("button", { name: press });
  const rows = async () => within(await screen.findByRole("region", { name: "production runs as" }));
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
    expect(shows.getByText("production then uses this Slack account for all your workflows.")).toBeInTheDocument();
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
    expect(shows.getByText("Your steps name different accounts. production uses one for all of them.")).toBeInTheDocument();
    expect(button()).toBeDisabled();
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
    expect(shows.getByText("production then uses this Slack account for all your workflows.")).toBeInTheDocument();
    fireEvent.click(button());
    expect(sentAccounts()).toEqual([[{ app: "slack", connection_id: "sara", replaces: null }]]);
  });

  it("says nothing of other workflows where everything is set already", async () => {
    const shows = await openWith([sheetsSet], { accounts_missing: [] });
    expect(shows.queryByText(/workflows/)).not.toBeInTheDocument();
    expect(button()).toBeEnabled();
  });

  it.each([
    [0, ""],
    [1, " 1 other workflow there uses it too."],
    [3, " 3 other workflows there use it too."],
  ])("lets one that can't run the version be replaced, saying before the press that %i others use it", async (other_workflows, tail) => {
    send.mockReturnValue(new Promise(() => undefined) as never);
    const why = 'The Slack account for production no longer works, so "Post to sales" can\'t run there.';
    const shows = await openWith([slack({ slot: slot("slack", "old@acme.com"), why, choices: [sara], chosen: "sara", other_workflows })]);

    expect(shows.getByRole("listitem")).toHaveTextContent(`${why}${tail}`);
    expect(shows.getByRole("listitem").textContent?.endsWith(`${why}${tail}`)).toBe(true);
    fireEvent.click(button());
    expect(sentAccounts()).toEqual([[{ app: "slack", connection_id: "sara", replaces: "set-slack" }]]);
  });

  it("says that other people's workflows run on it too, only where there are other people", async () => {
    const shows = await openWith([slack({ choices: [sara], chosen: "sara" })], { shared: true });
    expect(shows.getByText("Everyone's workflows in production will use this Slack account, not only yours.")).toBeInTheDocument();
    expect(shows.queryByText(/for all your workflows/)).not.toBeInTheDocument();
  });

  it("tells someone who may not set them who does, and offers nothing to press", async () => {
    const shows = await openWith([slack(), slack({ app: "notion" })], { may_assign: false });
    expect(shows.getByText("An owner or admin picks these.")).toBeInTheDocument();
    expect(shows.queryByRole("button")).not.toBeInTheDocument();
    expect(shows.queryByRole("combobox")).not.toBeInTheDocument();
    expect(button()).toBeDisabled();
  });

  it("tells two accounts of one name apart by the day", async () => {
    const twin = account("twin", "sara@acme.com", { created_at: "2026-12-02T10:00:00.000Z" });
    const shows = await openWith([slack({ choices: [sara, twin] })]);
    const names = shows.getAllByRole("option").map((option) => option.textContent);
    expect(names).toEqual(["Pick an account", expect.stringMatching(/^sara@acme\.com, connected .*20/), expect.stringMatching(/^sara@acme\.com, connected .*2/)]);
    expect(new Set(names).size).toBe(3);
  });

  it("keeps saying that somebody set another one meanwhile, beside what is set now", async () => {
    const shows = await openWith([slack({ choices: [sara], chosen: "sara" })]);
    const detail = "Somebody else has just set the Slack account for production. Look at it again.";
    send.mockRejectedValue(new api.ApiError(detail, 409, "environment_account_changed", { detail }));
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

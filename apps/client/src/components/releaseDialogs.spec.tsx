import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import type { AccountGap, EnvironmentReadiness, MissingVariable } from "@/api/environments";
import PromoteDialog from "@/components/PromoteDialog";
import PublishDialog from "@/components/PublishDialog";
import { READINESS_WAIT_MS } from "@/lib/useReadiness";
import { toast } from "@/lib/toast";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/components/DiffView", () => ({ default: () => null }));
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
const channel: MissingVariable = { name: "channel", node_id: "post", node_name: "Post to sales", exists: true };
const answer = (over: Partial<EnvironmentReadiness> = {}): EnvironmentReadiness => ({
  environment: { id: "env-prod", name: "production" },
  version_id: "v-3",
  version_number: 3,
  refusal: null,
  accounts_missing: [],
  variables_missing: [],
  code_steps_with_variables: [],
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
    ["an account", { accounts_missing: [noSlack] }],
    ["a variable", { variables_missing: [channel] }],
  ])("holds the button for %s alone", async (_, missing) => {
    ask.mockResolvedValue(answer(missing));
    render(shown);
    await screen.findByRole("alert");
    expect(button()).toBeDisabled();
  });

  it("names every account and variable missing there, each with where to set it in a new tab, and holds the button", async () => {
    ask.mockResolvedValue(answer({ accounts_missing: [noSlack], variables_missing: [channel] }));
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
      { accounts_missing: [{ app: "gmail", reason: "inactive_slot", why: 'The Gmail account for production no longer works, so "Send" can\'t run there.' }] },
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

it("asks nothing about a workflow from before workspaces, whose promote goes by the environment's name", () => {
  render(promote(true));
  expect(screen.getByRole("button", { name: "Promote to production" })).toBeEnabled();
  expect(ask).not.toHaveBeenCalled();
});

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as envApi from "@/api/environments";
import type { EnvironmentReadiness } from "@/api/environments";
import * as templatesApi from "@/api/templates";
import type { OrgSummary, StepAccount } from "@/api/client";
import SetupChecklist from "@/components/SetupChecklist";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import { ENV_POINTER_GATE, useOrgs } from "@/store/useOrgs";
import { useWorkflow } from "@/store/useWorkflow";

const reload = vi.fn();
let accounts: { steps: Record<string, StepAccount | null>; error: string | null; pending: boolean } = {
  steps: {},
  error: null,
  pending: false,
};
vi.mock("@/store/useStepAccounts", () => ({
  useStepAccounts: () => ({ ...accounts, connecting: {}, reload }),
}));
const NEXT = "To get real leads: save, publish, then put the address on your website.";
const LIVE = "Put the address from “Website form” on your website.";
vi.mock("@/components/PublishDialog", () => ({
  default: ({ latestVersion, onPublished }: { latestVersion: number; onPublished: (v: number) => void }) => (
    <button onClick={() => onPublished(latestVersion)}>Confirm publish v{latestVersion}</button>
  ),
}));
vi.mock("@/api/templates", async (importOriginal) => ({
  ...(await importOriginal<typeof templatesApi>()),
  getTemplate: vi.fn(),
}));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  listEnvironments: vi.fn(),
  getEnvironmentReadiness: vi.fn(),
}));

const readiness = (
  version: number,
  refusal: EnvironmentReadiness["refusal"],
  variables_missing: envApi.MissingVariable[] = [],
): EnvironmentReadiness => ({
  environment: { id: "env-prod", name: "production" },
  version_id: `v${version}`,
  version_number: version,
  refusal,
  accounts_missing: [],
  variables_missing,
  code_steps_with_variables: [],
});
const channel = { name: "channel", node_id: "post", node_name: "Post to Slack", exists: true };
const refused = (gaps: { steps?: envApi.SlotGap[]; triggers?: envApi.SlotGap[] }): EnvironmentReadiness["refusal"] => ({
  code: "environment_slots_empty",
  detail: `production has no Slack account yet, so "Post to Slack" can't run there. An owner or admin of the workspace picks one of their own under Integrations → Environments.`,
  environment: "production",
  apps: [...(gaps.triggers ?? []), ...(gaps.steps ?? [])].map((g) => g.app),
  steps: gaps.steps ?? [],
  ...(gaps.triggers ? { triggers: gaps.triggers } : {}),
});
const slackGap = { node_id: "post", node_name: "Post to Slack", app: "slack", reason: "empty_slot" };
const step = (node_id: string, app: string, state: StepAccount["state"], message: string | null): StepAccount =>
  ({ node_id, node_name: node_id, app, state, connection_id: null, accounts: [], managed_only: false, message }) as StepAccount;
const asRole = (role: "owner" | "member") =>
  useOrgs.setState({ orgs: [{ id: "o1", name: "Acme", is_personal: false, role } as OrgSummary], activeOrgId: "o1" });
const checklist = () => render(<SetupChecklist workflowId="wf-1" slug="daily-digest" onDismiss={vi.fn()} />);
const publish = () => screen.getByRole("button", { name: "Publish" });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(envApi.getEnvironmentReadiness).mockReset();
  accounts = { steps: {}, error: null, pending: false };
  asRole("owner");
  useWorkflow.setState({
    dirty: false,
    editLiveVersion: null,
    baseVersionId: "v1",
    workflowJson: {
      nodes: [
        { id: "summarize", node_type: "orchestr:agent" },
        { id: "post", node_type: "slack.send_channel_message" },
      ],
    },
  });
  vi.mocked(templatesApi.getTemplate).mockResolvedValue({ title: "Daily digest" } as templatesApi.TemplateDetail);
  vi.mocked(envApi.listEnvironments).mockResolvedValue({
    environments: [{ id: "env-prod", name: "production", is_prod: true } as envApi.Environment],
  });
});

describe("SetupChecklist — Production's accounts and Publish", () => {
  it("names the apps Production still needs, links an owner to Integrations' slots, and holds Publish", async () => {
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(1, refused({ steps: [slackGap] })));
    checklist();

    expect(await screen.findByText(/Production needs Slack/)).toBeInTheDocument();
    expect(envApi.getEnvironmentReadiness).toHaveBeenCalledWith("wf-1", "env-prod", undefined);
    expect(screen.getByRole("link", { name: "Assign it under Integrations" })).toHaveAttribute(
      "href",
      "/integrations?picker=0",
    );
    expect(publish()).toBeDisabled();
    expect(screen.getByText("Production needs its accounts first.")).toBeInTheDocument();
  });

  it("is not done with Production while a variable has no value there, names it, and holds Publish", async () => {
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(1, null, [channel]));
    checklist();

    expect(await screen.findByText(/Production has no value for channel/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set it in Variables" })).toHaveAttribute("href", "/integrations?picker=0#variables");
    const production = screen.getByText("Production's accounts and variables").closest("li")!;
    expect(within(production).getByLabelText("To do")).toBeInTheDocument();
    expect(publish()).toBeDisabled();
    expect(screen.getByText("Production needs its variables first.")).toBeInTheDocument();
  });

  it("says both where accounts and variables are missing", async () => {
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(
      readiness(1, refused({ steps: [slackGap] }), [channel, { ...channel, name: "limit" }]),
    );
    checklist();

    expect(await screen.findByText(/Production needs Slack/)).toBeInTheDocument();
    expect(screen.getByText(/Production has no value for channel, limit/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set them in Variables" })).toBeInTheDocument();
    expect(screen.getByText("Production needs its accounts and variables first.")).toBeInTheDocument();
  });

  it("names an app trigger's missing account as it names a step's", async () => {
    const watch = { node_id: "watch", node_name: "New customer", app: "stripe", reason: "empty_slot" };
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(1, refused({ triggers: [watch] })));
    checklist();

    expect(await screen.findByText(/Production needs Stripe/)).toBeInTheDocument();
  });

  it("asks again when the person comes back from assigning, and Publish then takes it live", async () => {
    vi.mocked(envApi.getEnvironmentReadiness)
      .mockResolvedValueOnce(readiness(1, refused({ steps: [slackGap] })))
      .mockResolvedValue(readiness(1, null));
    vi.mocked(templatesApi.getTemplate).mockResolvedValue({
      title: "Website lead",
      workflow: { nodes: [] },
      setup: [],
      first_run: { does: [], next: { says: NEXT, live: LIVE } },
    } as unknown as templatesApi.TemplateDetail);
    checklist();
    await screen.findByText(/Production needs Slack/);
    expect(screen.getByText(NEXT)).toBeInTheDocument();

    fireEvent.focus(window);
    expect(await screen.findByText("Production has an account for every app it runs.")).toBeInTheDocument();
    fireEvent.click(publish());
    fireEvent.click(screen.getByRole("button", { name: "Confirm publish v1" }));
    expect(await screen.findByText("It's live")).toBeInTheDocument();
    expect(useWorkflow.getState().editLiveVersion).toBe(1);
    expect(screen.queryByText(NEXT)).toBeNull();
    expect(screen.getByText(LIVE)).toBeInTheDocument();
  });

  it("says nothing more once it is live where the template has nothing left to do then", async () => {
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(1, null));
    vi.mocked(templatesApi.getTemplate).mockResolvedValue({
      title: "Website lead",
      workflow: { nodes: [] },
      setup: [],
      first_run: { does: [], next: { says: NEXT } },
    } as unknown as templatesApi.TemplateDetail);
    checklist();
    expect(await screen.findByText(NEXT)).toBeInTheDocument();
    act(() => useWorkflow.setState({ editLiveVersion: 1 }));
    expect(await screen.findByText("It's live")).toBeInTheDocument();
    expect(screen.queryByText(NEXT)).toBeNull();
  });

  it("judges the version the editor just saved, and publishes that one", async () => {
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValueOnce(readiness(1, null));
    checklist();
    await screen.findByText("Production has an account for every app it runs.");

    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(2, null));
    act(() => useWorkflow.setState({ baseVersionId: "v2" }));
    expect(publish()).toBeDisabled();
    await waitFor(() => expect(envApi.getEnvironmentReadiness).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(publish()).toBeEnabled());
    fireEvent.click(publish());
    expect(screen.getByRole("button", { name: "Confirm publish v2" })).toBeInTheDocument();
  });

  it("holds Publish while there are unsaved changes", async () => {
    useWorkflow.setState({ dirty: true });
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(1, null));
    checklist();

    expect(await screen.findByText("Save your changes first.")).toBeInTheDocument();
    expect(publish()).toBeDisabled();
  });

  it("tells a member, in words on screen, who assigns Production's accounts and who publishes", async () => {
    asRole("member");
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(1, refused({ steps: [slackGap] })));
    checklist();

    expect(await screen.findByText(/An owner or admin assigns it under Integrations/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /under Integrations/ })).toBeNull();
    expect(publish()).toBeDisabled();
    expect(screen.getByText(ENV_POINTER_GATE.publish)).toBeInTheDocument();
  });

  it("says a failed first check failed and retries it", async () => {
    vi.mocked(envApi.getEnvironmentReadiness)
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockResolvedValue(readiness(1, null));
    checklist();

    expect(await screen.findByText(/Couldn't reach the server/)).toBeInTheDocument();
    expect(screen.getByText("Couldn't check Production's accounts.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Production has an account for every app it runs.")).toBeInTheDocument();
  });

  it("holds its Retry, reading Retrying…, while Production is checked again, says so afresh when that fails, and hands focus to what it found", async () => {
    const again = Promise.withResolvers<EnvironmentReadiness>();
    const last = Promise.withResolvers<EnvironmentReadiness>();
    vi.mocked(envApi.getEnvironmentReadiness)
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockReturnValueOnce(again.promise)
      .mockReturnValueOnce(last.promise);
    const user = userEvent.setup();
    checklist();
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await act(async () => again.reject(new Error("Couldn't reach the server")));
    expect(added).toEqual(["Couldn't reach the server"]);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve(readiness(1, null)));
    expect(document.activeElement).toContainElement(screen.getByText("Production has an account for every app it runs."));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });

  it("hands focus to what it found when coming back checks Production again while its Retry holds focus", async () => {
    vi.mocked(envApi.getEnvironmentReadiness)
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockResolvedValue(readiness(1, null));
    checklist();
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());

    fireEvent.focus(window);
    const found = await screen.findByText("Production has an account for every app it runs.");
    expect(document.activeElement).toContainElement(found);
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });

  const checkTwice = async () => {
    const early = Promise.withResolvers<EnvironmentReadiness>();
    const latest = Promise.withResolvers<EnvironmentReadiness>();
    vi.mocked(envApi.getEnvironmentReadiness).mockReturnValueOnce(early.promise).mockReturnValueOnce(latest.promise);
    checklist();
    await waitFor(() => expect(envApi.getEnvironmentReadiness).toHaveBeenCalledTimes(1));
    act(() => useWorkflow.setState({ baseVersionId: "v2" }));
    await waitFor(() => expect(envApi.getEnvironmentReadiness).toHaveBeenCalledTimes(2));
    return { early, latest };
  };

  it("judges Production on the head it saved last when the check of an earlier one answers after it", async () => {
    const { early, latest } = await checkTwice();

    await act(async () => latest.resolve(readiness(2, null)));
    await act(async () => early.resolve(readiness(1, null)));

    expect(screen.getByText("Production has an account for every app it runs.")).toBeInTheDocument();
    expect(publish()).toBeEnabled();
  });

  it("says nothing failed when the check of an earlier head fails while the latest is still on its way", async () => {
    const { early, latest } = await checkTwice();

    await act(async () => early.reject(new Error("Couldn't reach the server")));
    expect(screen.getByText("Checking Production…")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => latest.resolve(readiness(2, null)));

    expect(publish()).toBeEnabled();
  });

  it("keeps the last answer when a later check fails", async () => {
    vi.mocked(envApi.getEnvironmentReadiness)
      .mockResolvedValueOnce(readiness(1, null))
      .mockRejectedValue(new Error("Couldn't reach the server"));
    checklist();
    await screen.findByText("Production has an account for every app it runs.");

    fireEvent.focus(window);
    await waitFor(() => expect(envApi.getEnvironmentReadiness).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Production has an account for every app it runs.")).toBeInTheDocument();
    expect(publish()).toBeEnabled();
  });
});

describe("SetupChecklist — your accounts for a test run", () => {
  beforeEach(() => vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(1, null)));

  it("says it is checking until every step has an answer, and never shows done meanwhile", async () => {
    accounts = { steps: {}, error: null, pending: true };
    checklist();

    expect(await screen.findByText("Checking your accounts…")).toBeInTheDocument();
    expect(screen.getAllByLabelText("To do").length).toBeGreaterThan(0);
  });

  it("offers Retry when the check failed", async () => {
    accounts = { steps: {}, error: "Couldn't check the accounts", pending: false };
    checklist();

    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(reload).toHaveBeenCalled();
  });

  it("holds its Retry, reading Retrying…, while your accounts are checked again, and hands focus to what it found", async () => {
    const held = Promise.withResolvers<void>();
    reload.mockReturnValueOnce(held.promise);
    accounts = { steps: {}, error: "Couldn't check the accounts", pending: false };
    const user = userEvent.setup();
    const { rerender } = checklist();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check your accounts.");
    act(() => retry.focus());

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(reload).toHaveBeenCalledTimes(1);
    await act(async () => {
      accounts = { steps: { post: step("post", "slack", "only", null) }, error: null, pending: false };
      rerender(<SetupChecklist workflowId="wf-1" slug="daily-digest" onDismiss={vi.fn()} />);
      held.resolve();
    });

    expect(document.activeElement).toContainElement(screen.getByText("Your accounts cover every step. Use Run to try it once."));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });

  it("names an app step's missing account to connect, and says what else a step needs in its own words", async () => {
    accounts = {
      steps: {
        post: step("post", "slack", "none", "No Slack account"),
        summarize: step("summarize", "claude", "several", "Pick which Claude account Summarize runs as"),
      },
      error: null,
      pending: false,
    };
    checklist();

    expect(await screen.findByText(/Connect Slack with the banner over the canvas/)).toBeInTheDocument();
    expect(screen.getByText(/Pick which Claude account Summarize runs as/)).toBeInTheDocument();
  });

  it("is done once every step has an account", async () => {
    accounts = { steps: { post: step("post", "slack", "only", null) }, error: null, pending: false };
    checklist();

    expect(await screen.findByText("Your accounts cover every step. Use Run to try it once.")).toBeInTheDocument();
  });
});

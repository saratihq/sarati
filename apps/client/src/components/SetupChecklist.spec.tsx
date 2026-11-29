import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as envApi from "@/api/environments";
import type { EnvironmentReadiness } from "@/api/environments";
import * as templatesApi from "@/api/templates";
import type { OrgSummary, StepAccount } from "@/api/client";
import SetupChecklist from "@/components/SetupChecklist";
import { useOrgs } from "@/store/useOrgs";
import { useWorkflow } from "@/store/useWorkflow";

let steps: Record<string, StepAccount | null> = {};
vi.mock("@/store/useStepAccounts", () => ({ useStepAccounts: () => ({ steps, connecting: {}, error: null, reload: vi.fn() }) }));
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

const readiness = (refusal: EnvironmentReadiness["refusal"]): EnvironmentReadiness => ({
  environment: { id: "env-prod", name: "production" },
  version_id: "v1",
  version_number: 1,
  refusal,
});
const slackMissing = readiness({
  code: "environment_slots_empty",
  detail: "production has no slack account assigned",
  environment: "production",
  apps: ["slack"],
  steps: [{ node_id: "post", node_name: "Post to Slack", app: "slack", reason: "empty_slot" }],
});
const asRole = (role: "owner" | "member") =>
  useOrgs.setState({
    orgs: [{ id: "o1", name: "Acme", is_personal: false, role } as OrgSummary],
    activeOrgId: "o1",
  });
const checklist = () => render(<SetupChecklist workflowId="wf-1" slug="daily-digest" onDismiss={vi.fn()} />);

beforeEach(() => {
  vi.clearAllMocks();
  steps = {};
  asRole("owner");
  useWorkflow.setState({ dirty: false, editLiveVersion: null });
  vi.mocked(templatesApi.getTemplate).mockResolvedValue({ title: "Daily digest" } as templatesApi.TemplateDetail);
  vi.mocked(envApi.listEnvironments).mockResolvedValue({
    environments: [{ id: "env-prod", name: "production", is_prod: true } as envApi.Environment],
  });
});

describe("SetupChecklist", () => {
  it("names the apps Production still needs, points an owner to Integrations, and holds Publish until they are assigned", async () => {
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(slackMissing);
    checklist();

    expect(await screen.findByText(/Production needs Slack/)).toBeInTheDocument();
    expect(envApi.getEnvironmentReadiness).toHaveBeenCalledWith("wf-1", "env-prod");
    expect(screen.getByRole("link", { name: "Assign it under Integrations" })).toHaveAttribute("href", "/integrations");
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
    expect(screen.getByText("Production needs its accounts first.")).toBeInTheDocument();
  });

  it("asks again when the person comes back from assigning, and then Publish takes it live", async () => {
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValueOnce(slackMissing).mockResolvedValue(readiness(null));
    checklist();
    await screen.findByText(/Production needs Slack/);

    fireEvent.focus(window);
    expect(await screen.findByText("Production has an account for every app it runs.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm publish v1" }));
    expect(await screen.findByText("It's live")).toBeInTheDocument();
    expect(useWorkflow.getState().editLiveVersion).toBe(1);
  });

  it("holds Publish while there are unsaved changes", async () => {
    useWorkflow.setState({ dirty: true });
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(null));
    checklist();

    expect(await screen.findByText("Save your changes first.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
  });

  it("tells a member who assigns Production's accounts, and never offers them Publish", async () => {
    asRole("member");
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(slackMissing);
    checklist();

    expect(await screen.findByText(/An owner or admin assigns it under Integrations/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Assign it under Integrations" })).toBeNull();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
  });

  it("says a failed check failed and retries it", async () => {
    vi.mocked(envApi.getEnvironmentReadiness)
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockResolvedValue(readiness(null));
    checklist();

    expect(await screen.findByText(/Couldn't reach the server/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("Production has an account for every app it runs.")).toBeInTheDocument());
  });

  it("names the apps your own accounts still lack for a test run", async () => {
    steps = {
      post: {
        node_id: "post",
        node_name: "Post to Slack",
        app: "slack",
        state: "none",
        connection_id: null,
        accounts: [],
        managed_only: false,
        message: "No Slack account",
      } as StepAccount,
    };
    vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(readiness(null));
    checklist();

    expect(await screen.findByText(/Connect Slack from the banner above/)).toBeInTheDocument();
  });
});

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import ConnectCaptureBanner from "@/components/ConnectCaptureBanner";
import EditorRunButton from "@/components/EditorRunButton";
import IntegrationsPage from "@/components/IntegrationsPage";
import IrNodeInspector from "@/components/IrNodeInspector";
import WorkflowOverviewPage from "@/components/WorkflowOverviewPage";
import { loadByoApps } from "@/lib/byoConnect";
import { useNewKeys } from "@/store/useNewKeys";
import { reloadStepAccounts } from "@/store/useStepAccounts";
import { useWorkflow } from "@/store/useWorkflow";
import { catalogEntryFor } from "./NodeCatalogPanel";
import type ReviewTestPanelType from "./ReviewTestPanel";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/workflows/wf-1/overview",
  useSearchParams: () => new URLSearchParams("picker=0"),
}));
vi.mock("@/components/WorkflowDetail", () => ({ useWorkflowContext: () => ({ workflowId: "wf-1", workflowName: "Digest", setWorkflowName: vi.fn() }) }));
vi.mock("@/components/BranchSelector", () => ({ default: () => null }));
vi.mock("@/components/EnvironmentsRail", () => ({ default: () => null }));
vi.mock("@/components/ActivityFeed", async () => {
  const { default: Panel } = await vi.importActual<{ default: typeof ReviewTestPanelType }>("./ReviewTestPanel");
  const environments = [{ id: "e1", name: "staging", is_prod: false }] as envApi.EnvironmentSummary[];
  const shown = { source: "v-2", target: "v-1" };
  const unused = { onStart: vi.fn(), onMoved: vi.fn(), onResult: vi.fn() };
  return { default: () => <Panel workflowId="wf-1" reviewId="rev" sourceBranch="shorter" shown={shown} environments={environments} result={null} canRun {...unused} /> };
});
vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/workflow-validation", async (importOriginal) => ({ ...(await importOriginal<object>()), useMissingRequired: () => [] }));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({ ...(await importOriginal<object>()), loadByoApps: vi.fn() }));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  connectionUse: vi.fn(() => Promise.resolve({ references: [], unlisted: 0 })),
  listEnvironments: vi.fn(),
}));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getNodeIconsBatch: vi.fn(() => Promise.resolve({})),
  getWorkflow: vi.fn(),
  listBranches: vi.fn(() => Promise.resolve({ branches: [] })),
  listTriggerActivations: vi.fn(),
  runAsAccounts: vi.fn(),
  listConnections: vi.fn(),
  getReviewTestReadiness: vi.fn(),
  replaceKey: vi.fn(),
  connectionAccount: vi.fn(() => Promise.resolve({ account: null })),
  testStep: vi.fn(),
  runWorkflowIr: vi.fn(),
  getRun: vi.fn(),
}));

const SAID = "GitHub refused the key";
const REFUSED = "GitHub refused the key of ana@example.com. Replace key";
/** How often the service has seen the key replaced, and whether it holds the connection for failed until then. */
let revision = 0;
let marked = true;
const failed = () => marked && revision === 0;

const refused_key: api.RefusedKey = { connection_id: "c1", key_revision: 0, app: "GitHub", account: "ana@example.com", trouble: "refused", replaced: false, note: null };
const step = { id: "post", name: "Open issues", node_type: "github.list_issues", type_version: 1, parameters: { repo: "app" }, position: { x: 0, y: 0 }, metadata: {} };
const trigger = { id: "push", name: "On a push", node_type: "github.push", parameters: {}, metadata: { trigger: true } };
const connection = () => ({ id: "c1", provider: "github", display_name: "Code", auth_type: "token", status: failed() ? "failed" : "active", account: null }) as api.Connection;
const answers = <T,>(of: () => unknown) => () => Promise.resolve(of() as T);

beforeEach(() => {
  revision = 0;
  marked = true;
  useNewKeys.setState({}, true);
  vi.mocked(loadByoApps).mockResolvedValue([{ slug: "github", name: "GitHub", scheme: { type: "apiKey", name: "Authorization", in: "header" } }] as never);
  vi.mocked(api.getWorkflow).mockImplementation(answers(() => ({ id: "wf-1", name: "Digest", live_version: 1, latest_version: 1, nodes: [trigger, step], env_pointers: [] })));
  vi.mocked(api.listConnections).mockImplementation(answers(() => ({ connections: [connection()] })));
  vi.mocked(api.runAsAccounts).mockImplementation(
    answers(() => ({
      steps: [
        failed()
          ? { node_id: "post", node_name: "Open issues", app: "github", state: "none", connection_id: null, accounts: [], message: "none", refused_key }
          : { node_id: "post", node_name: "Open issues", app: "github", state: "only", connection_id: "c1", accounts: ["c1"], message: null },
      ],
    })),
  );
  vi.mocked(api.listTriggerActivations).mockImplementation(
    answers(() => ({
      activations: [
        { environment: "production", environment_id: "e0", kind: "webhook", active: true, listening: true, status: "ok", last_error: null, trouble: null, refused_key: null, ...(failed() ? { held_back_by_slot: true, last_error: SAID, trouble: { kind: "held", fix: "key" }, refused_key } : {}) },
      ],
    })),
  );
  vi.mocked(api.getReviewTestReadiness).mockImplementation((...[, , , environment]) =>
    Promise.resolve({
      environment: null,
      blocked: failed() ? [{ node_id: "post", node_name: "Open issues", app: "github", reason: environment ? "inactive_slot" : "none", message: SAID, refused_key }] : [],
    } as api.ReviewTestReadiness),
  );
  vi.mocked(envApi.listEnvironments).mockImplementation(
    answers(() => ({
      environments: [{ id: "e1", name: "staging", is_prod: false, pointer_count: 0, trigger_count: 0, slots: [{ app: "github", connection_id: "c1", account_label: "Code", owner_user_id: "u1", owner_label: "ana@example.com", pasted_key: true, status: connection().status, status_reason: null, connected_at: null }] }],
    })),
  );
  vi.mocked(api.replaceKey).mockImplementation(() => {
    revision += 1;
    return Promise.resolve({ connection: connection(), key_revision: revision, detail: null, same_account: true, events: null, webhooks: { listening: 0, failed: [], failed_unlisted: 0, setting_up: [], setting_up_unlisted: 0 } });
  });
});

const user = userEvent.setup();
const replaceFrom = async (button: HTMLElement) => {
  await user.click(button);
  await user.type(await screen.findByTestId("byo-token"), "made-up-key{Enter}");
  await user.click(await screen.findByRole("button", { name: "Done" }));
};
const inside = (place: HTMLElement) => within(place).getByRole("button", { name: "Replace key" });

it.each<[string, () => HTMLElement]>([
  ["the banner", () => screen.getByTestId("connection-health-banner")],
  ["the trigger's card", () => screen.getByRole("region", { name: "Trigger" })],
  ["the review", () => screen.getByTestId("test-readiness")],
])("a key replaced from %s of the overview is refused nowhere on it, and its branch can be tested", async (_, from) => {
  render(<WorkflowOverviewPage />);
  await user.selectOptions(await screen.findByLabelText("Environment"), "staging");
  await waitFor(() => expect(screen.getAllByTestId("refused-key")).toHaveLength(3));
  await waitFor(() => expect(screen.getByRole("button", { name: "Test this branch" })).toBeDisabled());

  await replaceFrom(inside(from()));
  await waitFor(() => expect(screen.queryAllByTestId("refused-key")).toEqual([]));
  expect(screen.getByRole("button", { name: "Test this branch" })).toBeEnabled();
  expect(screen.getByText("Live")).toBeInTheDocument();
});

it.each<[string, () => HTMLElement]>([
  ["the run", () => screen.getAllByTestId("refused-key").find((key) => !key.closest('[data-testid="connect-capture-refused"], [data-testid="test-step-error"], [data-testid="connection-field"]'))!],
  ["the step's test", () => screen.getByTestId("test-step-error")],
  ["the step's account", () => screen.getByTestId("connection-field")],
])("a key replaced from %s in the editor is refused nowhere in it", async (_, from) => {
  marked = false;
  const doc = { version: "1", name: "digest", nodes: [step], edges: [] };
  useWorkflow.setState({ workflowId: "wf-1", workflowJson: doc, workflowIr: structuredClone(doc), lastGeneratedJson: structuredClone(doc), dirty: false });
  vi.mocked(catalogEntryFor).mockResolvedValue({ type: step.node_type, name: "List issues", category: "github", description: "", auth: "connection", parameters: { repo: { type: "SHORT_TEXT", label: "Repository", required: true } } } as api.NodeTypeEntry);
  vi.mocked(api.testStep).mockRejectedValue(new api.ApiError(SAID, 422, undefined, { detail: SAID, refused_key }));
  vi.mocked(api.runWorkflowIr).mockRejectedValue(new api.ApiError(SAID, 422, undefined, { detail: SAID, run_id: "r-1", node_id: "post" }));
  vi.mocked(api.getRun).mockResolvedValue({ run_id: "r-1", status: "error", error: SAID, steps: [{ step_key: "post", node_id: "post", status: "error", error: SAID, refused_key }] } as never);
  render(
    <>
      <EditorRunButton />
      <ConnectCaptureBanner />
      <IrNodeInspector nodeId="post" onClose={() => {}} />
    </>,
  );
  await waitFor(() => expect(screen.getByTestId("test-step-button")).toBeEnabled());
  await user.click(screen.getByTestId("test-step-button"));
  await screen.findByTestId("test-step-error");
  await user.click(screen.getByRole("button", { name: "Run" }));
  await waitFor(() => expect(screen.getAllByTestId("refused-key")).toHaveLength(2));
  marked = true;
  await reloadStepAccounts();
  await waitFor(() => expect(screen.getAllByTestId("refused-key").map((key) => key.textContent)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED]));

  await replaceFrom(inside(from()));
  const since = "GitHub refused the key used here. It has been replaced since.";
  await waitFor(() => expect(screen.getAllByTestId("refused-key").map((key) => key.textContent)).toEqual([since, since]));
  expect(screen.queryByRole("button", { name: "Replace key" })).toBeNull();
  expect(screen.getByTestId("test-step-button")).toBeEnabled();
});

it("a key replaced from an environment's row needs no attention under Default either", async () => {
  render(<IntegrationsPage />);
  expect(await screen.findByText(/1 needs attention/)).toBeInTheDocument();
  await replaceFrom(await screen.findByRole("button", { name: "Replace key of GitHub in staging" }));
  await waitFor(() => expect(screen.queryByText(/needs attention/)).toBeNull());
  expect(screen.queryByRole("button", { name: /^Replace key/ })).toBeNull();
});

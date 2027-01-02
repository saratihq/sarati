import { render, screen } from "@testing-library/react";
import { ReactFlowProvider, type NodeProps } from "@xyflow/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import ComposerBar from "@/components/ComposerBar";
import WorkflowNode from "@/components/WorkflowNode";
import type { AnswerSaid } from "@/lib/answering";
import { refreshComposerAvailability } from "@/lib/useComposerAvailable";
import { useComposer } from "@/store/useComposer";
import { useStepSamples } from "@/store/useStepSamples";
import { NO_WARNINGS, tellWarnings, useStepWarnings } from "@/store/useStepWarnings";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/api/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof agent>()),
  composerStatus: vi.fn(),
  composerAttach: vi.fn(),
  refreshSessionToken: vi.fn(),
}));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  runAsAccounts: vi.fn(),
}));

const runAsAccounts = vi.mocked(api.runAsAccounts);

function renderNode(id: string, nodeType: string, category: string, parameters: Record<string, unknown> = {}) {
  const props = {
    id,
    data: { label: id, color: "", category, nodeType, parameters, staticEntrance: true },
    selected: false,
  } as unknown as NodeProps;
  return render(
    <ReactFlowProvider>
      <ComposerBar workflowId="wf-1" />
      <WorkflowNode {...props} />
    </ReactFlowProvider>,
  );
}

it("says on a schedule's card when it runs, and on another trigger's what starts it", () => {
  vi.mocked(agent.composerStatus).mockResolvedValue({ available: false });
  const { unmount } = renderNode("Bread", "orchestr:schedule", "trigger", { cron: "0 9 * * *", timezone: "Asia/Dubai" });
  expect(screen.getByText("Every day 9:00 AM Dubai")).toHaveAttribute("title", "Every day at 9:00 AM, Asia/Dubai");
  unmount();

  renderNode("Orders", "orchestr:webhook", "trigger");
  expect(screen.getByText("Webhook")).toHaveAttribute("title", "Webhook");
});

it.each(["constructor", "toString"])("draws a step with the id %s like any other", (id) => {
  vi.mocked(agent.composerStatus).mockResolvedValue({ available: false });
  runAsAccounts.mockResolvedValue({ steps: [] });
  tellWarnings("doc", [{ code: "broken_reference", message: "Broken", node_id: id }]);
  renderNode(id, "gmail.send_message", "action");
  expect(screen.getByText(id)).toBeInTheDocument();
  expect(screen.getByTestId("node-warning").textContent).toBe("Broken reference");
  expect(screen.queryByTestId("node-pin")).toBeNull();
  useStepWarnings.setState(NO_WARNINGS);
});

describe("what the editor and the composer hold on a step", () => {
  const show = (inDiffMode: boolean) => {
    const data = { label: "Send", color: "", category: "action", nodeType: "gmail.send_message", parameters: {}, staticEntrance: true, inDiffMode };
    return render(
      <ReactFlowProvider>
        <WorkflowNode {...({ id: "send", data, selected: false } as unknown as NodeProps)} />
      </ReactFlowProvider>,
    );
  };

  it("shows on the step in the editor, and on neither version in a comparison", () => {
    useStepSamples.setState({ pinned: { send: true } });
    useComposer.setState({
      assumptions: { send: ["assumed: hourly"] },
      stepResults: { send: { status: "failed" } } as never,
    });
    const marks = ["node-pin", "node-assumption", "node-bead-failed"];
    const { unmount } = show(false);
    for (const mark of marks) expect(screen.getByTestId(mark)).toBeInTheDocument();
    unmount();

    show(true);
    for (const mark of marks) expect(screen.queryByTestId(mark)).not.toBeInTheDocument();
    useStepSamples.setState({ pinned: {} });
    useComposer.getState().reset();
  });
});

describe("what a card says about the answer", () => {
  const show = (nodeType: string, answerSaid?: AnswerSaid) => {
    const data = { label: "Last", color: "", category: "action", nodeType, parameters: {}, staticEntrance: true, answerSaid };
    return render(
      <ReactFlowProvider>
        <WorkflowNode {...({ id: "last", data, selected: false } as unknown as NodeProps)} />
      </ReactFlowProvider>,
    );
  };

  it("stands under a step that gives it, in the warning's colour where another may", () => {
    const { unmount } = show("gmail.send_message", { tag: { text: "Answers when the run ends", title: "At the end." } });
    const tag = screen.getByTestId("node-answer-tag");
    expect(tag).toHaveTextContent("Answers when the run ends");
    expect(tag).toHaveAttribute("title", "At the end.");
    expect(tag.style.color).toBe("var(--orchestr-ink-subtle)");
    unmount();
    show("gmail.send_message", { tag: { text: "Answers if it ends last", title: "Two.", warns: true } });
    expect(screen.getByTestId("node-answer-tag").style.color).toBe("var(--orchestr-warning)");
  });

  it("takes the place of a Reply step's kind, and is left out where nothing is known of it", () => {
    const { unmount } = show("orchestr:respond", { subtitle: "Answers now, the run goes on" });
    expect(screen.getByText("Answers now, the run goes on")).toBeInTheDocument();
    expect(screen.queryByText("Reply")).not.toBeInTheDocument();
    unmount();
    show("orchestr:respond");
    expect(screen.getByText("Reply")).toBeInTheDocument();
    expect(screen.queryByTestId("node-answer-tag")).not.toBeInTheDocument();
  });
});

describe("the composer's Connect chip on a canvas node", () => {
  beforeEach(() => {
    refreshComposerAvailability();
    useComposer.getState().reset();
    vi.mocked(agent.composerStatus).mockResolvedValue({ available: true });
    vi.mocked(agent.composerAttach).mockImplementation(async function* () {});
  });

  it("shows on an app trigger as the composer placed it — what a trigger listens as is its environment's", async () => {
    useWorkflow.setState({
      workflowJson: {
        nodes: [
          {
            id: "trigger",
            name: "New email",
            node_type: "gmail.new_email_trigger",
            parameters: {},
            metadata: { trigger: true },
          },
        ],
        edges: [],
      },
    });
    useComposer.setState({ connectionNeeds: { trigger: { provider: "gmail", providerLabel: "Gmail" } } });
    runAsAccounts.mockResolvedValue({ steps: [] });
    renderNode("trigger", "gmail.new_email_trigger", "trigger");

    expect(await screen.findByTestId("node-connect")).toHaveTextContent("Gmail");
  });

  it("stays off a step that connecting wouldn't fix, though the composer asked while it had none", async () => {
    useWorkflow.setState({
      workflowJson: {
        nodes: [
          { id: "send_report", name: "Email me", node_type: "gmail.send_email", parameters: {} },
          { id: "post", name: "Post", node_type: "slack.send_channel_message", parameters: {} },
        ],
        edges: [],
      },
    });
    useComposer.setState({
      connectionNeeds: {
        send_report: { provider: "gmail", providerLabel: "Gmail" },
        post: { provider: "slack", providerLabel: "Slack" },
      },
    });
    runAsAccounts.mockResolvedValue({
      steps: [
        {
          node_id: "send_report",
          node_name: "Email me",
          app: "gmail",
          state: "several",
          connection_id: null,
          accounts: ["conn-1", "conn-2"],
          managed_only: false,
          message: 'Step "Email me" has no gmail account chosen and you have 2 active gmail accounts — pick one on the step',
        },
        {
          node_id: "post",
          node_name: "Post",
          app: "slack",
          state: "none",
          connection_id: null,
          accounts: [],
          managed_only: false,
          message: 'Step "Post" has no slack account to run as — connect one',
        },
      ],
    });
    renderNode("send_report", "gmail.send_email", "action");

    expect(await screen.findByTestId("composer-connects")).toHaveTextContent("Slack");
    expect(screen.queryByTestId("node-connect")).not.toBeInTheDocument();
  });

  it("shows on a step as the composer placed it while what the step runs as can't be checked", async () => {
    useWorkflow.setState({
      workflowJson: {
        nodes: [{ id: "send_report", name: "Email me", node_type: "gmail.send_email", parameters: {} }],
        edges: [],
      },
    });
    useComposer.setState({ connectionNeeds: { send_report: { provider: "gmail", providerLabel: "Gmail" } } });
    runAsAccounts.mockRejectedValue(new Error("The service is unreachable."));
    renderNode("send_report", "gmail.send_email", "action");

    expect(await screen.findByTestId("node-connect")).toHaveTextContent("Gmail");
  });

  it("stays off a step that already runs as an account", async () => {
    useWorkflow.setState({
      workflowJson: {
        nodes: [{ id: "send_report", name: "Email me", node_type: "gmail.send_email", parameters: {} }],
        edges: [],
      },
    });
    useComposer.setState({ connectionNeeds: { send_report: { provider: "gmail", providerLabel: "Gmail" } } });
    runAsAccounts.mockResolvedValue({
      steps: [
        {
          node_id: "send_report",
          node_name: "Email me",
          app: "gmail",
          state: "only",
          connection_id: "conn-1",
          accounts: ["conn-1"],
          managed_only: false,
          message: null,
        },
      ],
    });
    renderNode("send_report", "gmail.send_email", "action");

    await vi.waitFor(() => expect(runAsAccounts).toHaveBeenCalled());
    await runAsAccounts.mock.results[0]!.value;
    expect(screen.queryByTestId("node-connect")).not.toBeInTheDocument();
  });
});

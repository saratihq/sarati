import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as templatesApi from "@/api/templates";
import EditorRunButton from "@/components/EditorRunButton";
import { connectAppWithFeedback } from "@/lib/managedConnect";
import { useStepSamples } from "@/store/useStepSamples";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";

vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  runWorkflowIr: vi.fn(),
  listRuns: vi.fn(),
  listNodeTypes: vi.fn(),
  loadNodeTypeOptions: vi.fn(),
  runAsAccounts: vi.fn(),
}));
vi.mock("@/api/templates", async (importOriginal) => ({ ...(await importOriginal<typeof templatesApi>()), getTemplate: vi.fn() }));
vi.mock("@/lib/managedConnect", async (importOriginal) => ({ ...(await importOriginal<object>()), connectAppWithFeedback: vi.fn() }));
vi.mock("@/lib/workflow-validation", async (importOriginal) => ({ ...(await importOriginal<object>()), useMissingRequired: () => [] }));

const runWorkflowIr = vi.mocked(api.runWorkflowIr);
const listRuns = vi.mocked(api.listRuns);
const loadNodeTypeOptions = vi.mocked(api.loadNodeTypeOptions);
const getTemplate = vi.mocked(templatesApi.getTemplate);
const connectApp = vi.mocked(connectAppWithFeedback);
const scope = () => sampleScopeOf(useWorkflow.getState());

const START = { name: "Sara Khan", email: "sara@example.com" };
const DOC = {
  name: "Leads",
  nodes: [
    { id: "trigger", name: "Form", node_type: "orchestr:webhook", parameters: {} },
    { id: "row", name: "Add the lead", node_type: "google_sheets.append_row", parameters: { range: "Leads!A:C" } },
    { id: "post", name: "Tell the team", node_type: "slack.send_channel_message", parameters: { channel: "C012" } },
  ],
  edges: [],
};
const FIRST: templatesApi.TemplateFirstRun = {
  start: START,
  begins: { says: "Starts with an example lead: Sara Khan, sara@example.com." },
  does: [
    { node_id: "row", says: "Adds a row to {where} in your Google Sheet", where: { field: "range", unnamed: "the tab you picked" } },
    { node_id: "post", says: "Sends a message to {where}", where: { field: "channel", unnamed: "the channel you picked" } },
  ],
  later: "Real forms come in once you publish.",
};

// Each template is asked for once, so every test brings one of its own.
let nth = 0;
const fromTemplate = (over: object = {}, first_run: templatesApi.TemplateFirstRun | null = FIRST) => {
  getTemplate.mockResolvedValue({ workflow: DOC, first_run, setup: [] } as unknown as templatesApi.TemplateDetail);
  useWorkflow.setState({ workflowJson: DOC, workflowId: null, templateSlug: `lead-${++nth}`, ranForReal: false, ...over });
};
const button = (name: string) => screen.getByRole("button", { name });
// It waits until it is known which apps are connected.
const runNow = async () => {
  await waitFor(() => expect(button("Run now")).not.toHaveAttribute("aria-disabled", "true"));
  await userEvent.click(button("Run now"));
};
const asked = () => screen.findByRole("dialog", { name: "Run once, for real" });
const lines = () => within(screen.getByRole("dialog")).getAllByRole("listitem").map((li) => li.textContent);
const setChannel = (channel: string) =>
  useWorkflow.setState({ workflowJson: { ...DOC, nodes: DOC.nodes.map((n) => (n.id === "post" ? { ...n, parameters: { channel } } : n)) } });

beforeEach(() => {
  vi.clearAllMocks();
  useStepSamples.getState().clear();
  connectApp.mockResolvedValue("conn-new");
  runWorkflowIr.mockResolvedValue({ run_id: "r-1", outputs: {} } as api.RunIrResult);
  listRuns.mockResolvedValue({ runs: [] });
  vi.mocked(api.listNodeTypes).mockResolvedValue({
    node_types: [
      { type: "google_sheets.append_row", parameters: { range: { type: "STRING" } } },
      { type: "slack.send_channel_message", parameters: { channel: { type: "DROPDOWN" } } },
    ] as unknown as api.NodeTypeEntry[],
  });
  loadNodeTypeOptions.mockResolvedValue({ options: [{ label: "#sales", value: "C012" }], disabled: false });
  vi.mocked(api.runAsAccounts).mockResolvedValue({ steps: [{ node_id: "post", connection_id: "conn-1" } as api.StepAccount] });
});

describe("the first real Run of a workflow from a template", () => {
  it("says what it does, where, and what comes later, and runs nothing yet", async () => {
    fromTemplate();
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));

    const dialog = await asked();
    expect(dialog).toHaveFocus();
    expect(within(dialog).getByText(FIRST.begins!.says)).toBeInTheDocument();
    await waitFor(() => expect(lines()).toEqual(["Adds a row to Leads in your Google Sheet", "Sends a message to #sales"]));
    expect(within(dialog).getByText("#sales").tagName).toBe("STRONG");
    await waitFor(() => expect(loadNodeTypeOptions).toHaveBeenLastCalledWith("slack.send_channel_message", { prop: "channel", connection_id: "conn-1" }));
    expect(within(dialog).getByText(FIRST.later!)).toBeInTheDocument();
    expect(button("Run")).toHaveAttribute("aria-expanded", "true");
    expect(runWorkflowIr).not.toHaveBeenCalled();
  });

  it("starts with the template's example once told to, and the next one runs at once with it too", async () => {
    fromTemplate();
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    await asked();
    await runNow();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runWorkflowIr.mock.calls[0]!.slice(0, 2)).toEqual([DOC, START]);
    await screen.findByText("Completed");
    expect(screen.getByText("Started with the template's example.")).toBeInTheDocument();
    expect(button("Run")).toHaveAttribute("title", "Starts with the template's example");
    await userEvent.click(button("Run"));
    await waitFor(() => expect(runWorkflowIr).toHaveBeenCalledTimes(2));
    expect(runWorkflowIr.mock.calls[1]![1]).toEqual(START);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["Cancel", () => userEvent.click(button("Cancel"))],
    ["Escape", () => userEvent.keyboard("{Escape}")],
    ["Run itself", () => userEvent.click(button("Run"))],
  ])("closes on %s, runs nothing, and asks again", async (_, close) => {
    fromTemplate();
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    await asked();
    await close();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button("Run")).toHaveFocus();
    expect(runWorkflowIr).not.toHaveBeenCalled();
    await userEvent.click(button("Run"));
    expect(await asked()).toBeInTheDocument();
  });

  it("is not what a dry run is: that starts with the example and asks nothing, before or while the window is open", async () => {
    fromTemplate();
    render(<EditorRunButton />);
    await userEvent.click(button("Dry run"));
    await waitFor(() => expect(runWorkflowIr).toHaveBeenCalledTimes(1));
    await screen.findByText("Dry run complete");
    await userEvent.click(button("Run"));
    await asked();
    await userEvent.click(button("Dry run"));
    await waitFor(() => expect(runWorkflowIr).toHaveBeenCalledTimes(2));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runWorkflowIr.mock.calls.map(([, start, opts]) => [start, opts?.dryRun])).toEqual([[START, true], [START, true]]);
  });

  it("asks again after one that failed", async () => {
    fromTemplate();
    runWorkflowIr.mockRejectedValueOnce(new Error("“Add the lead” has no Google Sheets account to run as."));
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    await asked();
    await runNow();
    await screen.findByText("Failed");

    await userEvent.click(button("Run"));
    expect(await asked()).toBeInTheDocument();
    expect(runWorkflowIr).toHaveBeenCalledTimes(1);
  });

  it("connects the apps still missing one after the other, then runs", async () => {
    const accounts = (...none: string[]) =>
      vi.mocked(api.runAsAccounts).mockResolvedValue({
        steps: [["row", "google-sheets"], ["post", "slack"]].map(
          ([node_id, app]) => ({ node_id, app, state: none.includes(app!) ? "none" : "only", connection_id: null }) as api.StepAccount,
        ),
      });
    fromTemplate();
    accounts("google-sheets", "slack");
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    const dialog = await asked();
    const blue = () => within(dialog).getAllByRole("button").at(-1)!;
    await waitFor(() => expect(blue()).toHaveTextContent("Connect Google Sheets"));
    expect(blue()).toHaveAttribute("data-variant", "ai");
    expect(within(dialog).getByText("Google Sheets and Slack aren't connected yet.")).toBeInTheDocument();
    expect(within(dialog).queryByText(FIRST.later!)).toBeNull();

    accounts("slack");
    await userEvent.click(blue());
    expect(connectApp).toHaveBeenLastCalledWith("google-sheets", "Google Sheets");
    await waitFor(() => expect(blue()).toHaveTextContent("Connect Slack"));
    expect(within(dialog).getByText("Slack isn't connected yet.")).toBeInTheDocument();
    accounts();
    await userEvent.click(blue());
    await waitFor(() => expect(blue()).toHaveTextContent("Run now"));
    expect(within(dialog).getByText(FIRST.later!)).toBeInTheDocument();
    await waitFor(() => expect(dialog).toHaveFocus());
    expect(runWorkflowIr).not.toHaveBeenCalled();
    await userEvent.click(blue());
    expect(runWorkflowIr).toHaveBeenCalledTimes(1);
  });

  it("starts with the sample you gave the trigger in place of the template's example, and says so", async () => {
    fromTemplate();
    act(() => useStepSamples.getState().setSample(scope(), "trigger", { email: "ana@example.com" }));
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    const dialog = await asked();
    expect(within(dialog).getByText("Starts with the sample you gave the trigger.")).toBeInTheDocument();
    expect(within(dialog).queryByText(FIRST.begins!.says)).toBeNull();
    await runNow();
    expect(runWorkflowIr.mock.calls[0]![1]).toEqual({ email: "ana@example.com" });
  });

  it("asks of a saved workflow only until one of its runs completed for real", async () => {
    const ran = (dry_run: boolean, status = "completed") => ({ runs: [{ run_id: "r", dry_run, status } as api.ListedRun] });
    fromTemplate({ workflowId: "wf-1" });
    for (const runs of [ran(true), ran(false, "error")]) {
      listRuns.mockResolvedValue(runs);
      const { unmount } = render(<EditorRunButton />);
      await userEvent.click(button("Run"));
      expect(await asked()).toBeInTheDocument();
      unmount();
    }

    listRuns.mockResolvedValue(ran(false));
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    await waitFor(() => expect(runWorkflowIr).toHaveBeenCalledTimes(1));
    expect(listRuns).toHaveBeenLastCalledWith({ workflowId: "wf-1" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names a place in the template's words while it isn't known, and follows the canvas", async () => {
    fromTemplate();
    loadNodeTypeOptions.mockRejectedValue(new Error("down"));
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    await asked();
    await waitFor(() => expect(lines()[1]).toBe("Sends a message to the channel you picked"));

    loadNodeTypeOptions.mockResolvedValue({ options: [{ label: "#leads", value: "C099" }], disabled: false });
    act(() => setChannel("C099"));
    await waitFor(() => expect(lines()[1]).toBe("Sends a message to #leads"));
    act(() => setChannel("{{row.channel}}"));
    expect(lines()[1]).toBe("Sends a message to the channel an earlier step names");
    act(() => {
      useStepSamples.getState().setSample(scope(), "post", { ok: true });
      useStepSamples.getState().pinStep("post");
    });
    expect(lines()[1]).toBe("“Tell the team” uses its pinned answer");
  });

  it("says that it also runs the steps you added", async () => {
    fromTemplate({ workflowJson: { ...DOC, nodes: [...DOC.nodes, { id: "mail", name: "Mail", node_type: "gmail.send_email", parameters: {} }] } });
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    await asked();
    expect(lines().at(-1)).toBe("Also runs the steps you added");
  });
});

describe("Run where no template says anything", () => {
  it.each([
    ["the template is gone from this release", () => getTemplate.mockRejectedValue(new api.ApiError("not found", 404))],
    ["the template has no such words", () => getTemplate.mockResolvedValue({ workflow: DOC, first_run: null } as unknown as templatesApi.TemplateDetail)],
  ])("runs at once with an empty event when %s", async (_, answer) => {
    fromTemplate();
    answer();
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    await waitFor(() => expect(runWorkflowIr).toHaveBeenCalledTimes(1));
    expect(runWorkflowIr.mock.calls[0]![1]).toEqual({});
  });

  it("doesn't run what it couldn't look up, says so, and looks again", async () => {
    fromTemplate();
    getTemplate.mockRejectedValue(new Error("down"));
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    expect(await screen.findByText(/Couldn't look up what this workflow starts with/)).toBeInTheDocument();
    expect(runWorkflowIr).not.toHaveBeenCalled();

    getTemplate.mockResolvedValue({ workflow: DOC, first_run: FIRST, setup: [] } as unknown as templatesApi.TemplateDetail);
    await userEvent.click(button("Run"));
    expect(await asked()).toBeInTheDocument();
  });
});

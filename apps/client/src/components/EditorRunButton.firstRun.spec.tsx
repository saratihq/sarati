import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as templatesApi from "@/api/templates";
import EditorRunButton from "@/components/EditorRunButton";
import { useWorkflow } from "@/store/useWorkflow";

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
vi.mock("@/lib/workflow-validation", () => ({ useMissingRequired: () => [] }));

const runWorkflowIr = vi.mocked(api.runWorkflowIr);
const listRuns = vi.mocked(api.listRuns);
const loadNodeTypeOptions = vi.mocked(api.loadNodeTypeOptions);
const getTemplate = vi.mocked(templatesApi.getTemplate);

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
  getTemplate.mockResolvedValue({ workflow: DOC, first_run } as unknown as templatesApi.TemplateDetail);
  useWorkflow.setState({ workflowJson: DOC, workflowId: null, templateSlug: `lead-${++nth}`, ranForReal: false, ...over });
};
const button = (name: string) => screen.getByRole("button", { name });
const asked = () => screen.findByRole("dialog", { name: "Run once, for real" });
const lines = () => within(screen.getByRole("dialog")).getAllByRole("listitem").map((li) => li.textContent);
const setChannel = (channel: string) =>
  useWorkflow.setState({ workflowJson: { ...DOC, nodes: DOC.nodes.map((n) => (n.id === "post" ? { ...n, parameters: { channel } } : n)) } });

beforeEach(() => {
  vi.clearAllMocks();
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
    await userEvent.click(button("Run now"));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runWorkflowIr.mock.calls[0]!.slice(0, 2)).toEqual([DOC, START]);
    await screen.findByText("Completed");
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

  it("asks of a saved workflow only until one of its runs was real", async () => {
    const ran = (dry_run: boolean) => ({ runs: [{ run_id: "r", dry_run } as api.ListedRun] });
    fromTemplate({ workflowId: "wf-1" });
    listRuns.mockResolvedValue(ran(true));
    const { unmount } = render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    expect(await asked()).toBeInTheDocument();
    unmount();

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
    expect(lines()[1]).toBe("Sends a message to the channel you picked");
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
  ])("runs at once with nothing when %s", async (_, answer) => {
    fromTemplate();
    answer();
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    await waitFor(() => expect(runWorkflowIr).toHaveBeenCalledTimes(1));
    expect(runWorkflowIr.mock.calls[0]![1]).toBeUndefined();
  });

  it("doesn't run what it couldn't look up, says so, and looks again", async () => {
    fromTemplate();
    getTemplate.mockRejectedValue(new Error("down"));
    render(<EditorRunButton />);
    await userEvent.click(button("Run"));
    expect(await screen.findByText(/Couldn't look up what this workflow starts with/)).toBeInTheDocument();
    expect(runWorkflowIr).not.toHaveBeenCalled();

    getTemplate.mockResolvedValue({ workflow: DOC, first_run: FIRST } as unknown as templatesApi.TemplateDetail);
    await userEvent.click(button("Run"));
    expect(await asked()).toBeInTheDocument();
  });
});

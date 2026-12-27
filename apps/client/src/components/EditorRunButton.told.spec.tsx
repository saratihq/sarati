import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as templatesApi from "@/api/templates";
import EditorRunButton from "@/components/EditorRunButton";
import { Sentence } from "@/components/TemplateSentence";
import { useStepSamples } from "@/store/useStepSamples";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  runWorkflowIr: vi.fn(),
  getRun: vi.fn(),
  listNodeTypes: vi.fn(),
  loadNodeTypeOptions: vi.fn(),
  runAsAccounts: vi.fn(),
}));
vi.mock("@/api/templates", async (importOriginal) => ({ ...(await importOriginal<typeof templatesApi>()), getTemplate: vi.fn() }));

const runWorkflowIr = vi.mocked(api.runWorkflowIr);
const getRun = vi.mocked(api.getRun);

const DRAFT = {
  name: "Never miss a website lead",
  nodes: [
    { id: "form", name: "Website form", node_type: "orchestr:webhook", parameters: {} },
    { id: "customer", name: "Your ideal customer", node_type: "text.replace", parameters: { text: "Example: a company" } },
    { id: "row", name: "Add to the lead sheet", node_type: "sheets.insert_row", parameters: { spreadsheetId: "s-1", range: "A:D" } },
    { id: "post", name: "Tell the team", node_type: "slack.send_channel_message", parameters: { channel: "C012", text: "New lead" } },
  ],
  edges: [],
};
const NEXT = "Save, then publish to get real leads.";
const FIRST_RUN: templatesApi.TemplateFirstRun = {
  start: { name: "Sara Khan" },
  does: [
    { node_id: "row", says: "Adds a row", did: { says: "Added a row to {where}", where: { field: "spreadsheetId", unnamed: "your Google Sheet" } } },
    { node_id: "post", says: "Sends a message", did: { says: "Sent a message to {where}", where: { field: "channel", unnamed: "the channel you picked" } } },
  ],
  next: { says: NEXT, opens: { node_id: "customer", field: "text", label: "Write your own customer" } },
};
const OUTPUTS = { row: { updatedRows: 1 }, post: { ok: true } };
const ran = (node_id: string, status = "completed") => ({ step_key: node_id, node_id, status }) as api.RunStepInfo;

const drafted = (nodes: object[] = DRAFT.nodes) => act(() => useWorkflow.setState({ workflowJson: { ...DRAFT, nodes } }));
let nth = 0;
/** The draft of a template that ran for real before, so Run asks nothing. */
const running = async (first_run: templatesApi.TemplateFirstRun = FIRST_RUN, over: object = {}) => {
  vi.mocked(templatesApi.getTemplate).mockResolvedValue({ workflow: DRAFT, first_run, setup: [] } as unknown as templatesApi.TemplateDetail);
  useWorkflow.setState({ templateSlug: `told-${++nth}`, ranForReal: true, ...over });
  const onOpenStep = vi.fn();
  render(<EditorRunButton onOpenStep={onOpenStep} />);
  await act(async () => {});
  await userEvent.click(screen.getByRole("button", { name: "Run" }));
  return onOpenStep;
};
const lines = async () => (await screen.findAllByRole("listitem")).map((li) => li.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
  useWorkflow.getState().resumeDraftIr(DRAFT);
  runWorkflowIr.mockResolvedValue({ outputs: OUTPUTS });
  getRun.mockResolvedValue({ status: "completed", steps: [ran("row"), ran("post")] } as api.RunDetail);
  vi.mocked(api.listNodeTypes).mockResolvedValue({
    node_types: [
      { type: "sheets.insert_row", category: "sheets", parameters: { spreadsheetId: { type: "DROPDOWN", label: "Spreadsheet" } } },
      { type: "slack.send_channel_message", category: "slack", parameters: { channel: { type: "DROPDOWN", label: "Channel" } } },
      { type: "http.send_request", category: "http", parameters: {} },
      { type: "text.replace", category: "text", parameters: { text: { type: "LONG_TEXT", label: "Text" } } },
    ] as unknown as api.NodeTypeEntry[],
  });
  vi.mocked(api.loadNodeTypeOptions).mockImplementation(async (_, { prop }) => ({
    options: prop === "channel" ? [{ label: "#sales", value: "C012" }] : [{ label: "Website leads", value: "s-1" }, { label: "Budget", value: "s-2" }],
    disabled: false,
  }));
  vi.mocked(api.runAsAccounts).mockResolvedValue({ steps: [] });
});

describe("a template's run that ended", () => {
  it("says what it did and what comes next, with what the steps returned a press away", async () => {
    await running();
    await waitFor(async () => expect(await lines()).toEqual(["Added a row to Website leads", "Sent a message to #sales"]));
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.getByText(NEXT)).toBeInTheDocument();
    expect(screen.queryByText(/Real effects can fire/)).toBeNull();
    expect(screen.queryByText("Started with the template's example.")).toBeNull();

    expect(screen.getByText(/updatedRows/)).not.toBeVisible();
    await userEvent.click(screen.getByText("What each step returned"));
    expect(screen.getByText(/updatedRows/)).toBeVisible();
  });

  it("goes on naming what it ran, whatever is picked on the canvas since", async () => {
    await running();
    await screen.findByText("Website leads");
    act(() => useWorkflow.getState().updateIrNode("row", { parameters: { spreadsheetId: "s-2", range: "A:D" } }));
    await act(async () => {});
    expect((await lines())[0]).toBe("Added a row to Website leads");
  });

  it("links the sheet it wrote to, and nothing else", async () => {
    await running();
    await screen.findByText("Website leads");
    const link = screen.getByRole("link");
    expect(link).toHaveTextContent("Website leads");
    expect(link).toHaveAttribute("href", "https://docs.google.com/spreadsheets/d/s-1/edit");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("links no sheet of a run still to come", async () => {
    render(<Sentence sentence={FIRST_RUN.does[0]!.did!} nodeId="row" />);
    expect(await screen.findByText("Website leads")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("opens the step the template names, at its field, and makes way for it", async () => {
    const onOpenStep = await running();
    await userEvent.click(await screen.findByRole("button", { name: "Write your own customer" }));
    expect(onOpenStep).toHaveBeenCalledWith("customer", "text");
    expect(screen.queryByText("Completed")).toBeNull();
  });

  it("offers no such button once that field was changed", async () => {
    drafted(DRAFT.nodes.map((n) => (n.id === "customer" ? { ...n, parameters: { text: "Bakeries in Ghent" } } : n)));
    await running();
    await screen.findByText(NEXT);
    expect(screen.queryByRole("button", { name: "Write your own customer" })).toBeNull();
  });

  it("goes on saying what comes next once the workflow is saved, until it is published", async () => {
    await running(FIRST_RUN, { workflowId: "wf-1", editLiveVersion: null });
    expect(await screen.findByText(NEXT)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Write your own customer" })).toBeInTheDocument();
    act(() => useWorkflow.setState({ editLiveVersion: 1 }));
    expect(await lines()).toHaveLength(2);
    expect(screen.queryByText(NEXT)).toBeNull();
    expect(screen.queryByRole("button", { name: "Write your own customer" })).toBeNull();
  });

  it("says what it came to in the words a step returned", async () => {
    runWorkflowIr.mockResolvedValue({ outputs: { ...OUTPUTS, row: { note: "50 judged, 10 left: run again." } } });
    await running({ ...FIRST_RUN, result: { says: "It is there.", from: { node_id: "row", field: "note" } } });
    expect(await screen.findByText("50 judged, 10 left: run again.")).toBeInTheDocument();
  });

  it("says which step failed and why, and what was done before that", async () => {
    runWorkflowIr.mockRejectedValue(new api.ApiError("slack.send_channel_message failed: channel_not_found", 422, undefined, { run_id: "r-9", failed_node_id: "post" }));
    getRun.mockResolvedValue({ status: "error", steps: [ran("row"), ran("post", "error")] } as api.RunDetail);
    await running();
    expect(await screen.findByText("Done before that:")).toBeInTheDocument();
    await waitFor(async () => expect(await lines()).toEqual(["Added a row to Website leads"]));
    expect(getRun.mock.calls).toEqual([["r-9", { stepOutputs: false }]]);
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("channel_not_found")).toBeInTheDocument();
    expect(screen.getByText("Another run does this again.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tell the team" })).toBeInTheDocument();
    expect(screen.queryByText(NEXT)).toBeNull();
  });

  it("names your own refused key with the way to a new one, and what was done before that", async () => {
    const refused_key: api.RefusedKey = { connection_id: "c1", app: "Slack", account: "you@e2e.local", trouble: "refused", replaced: false, note: null };
    runWorkflowIr.mockRejectedValue(new api.ApiError("Slack refused the key", 422, undefined, { run_id: "r-9", failed_node_id: "post" }));
    getRun.mockResolvedValue({ status: "error", steps: [ran("row"), { ...ran("post", "error"), refused_key }] } as api.RunDetail);
    await running();
    expect(await screen.findByTestId("refused-key")).toHaveTextContent("Slack refused the key of you@e2e.local. Replace key");
    await waitFor(async () => expect(await lines()).toEqual(["Added a row to Website leads"]));
  });

  describe("that a code step stopped", () => {
    const WHY = "Your Claude account has no credit.";
    const stop = { id: "stop", name: "Stop if Claude can't be asked", node_type: "orchestr:code", parameters: { code: "throw 1" } };
    const edge = (source_node_id: string, port_type: string) => ({ source_node_id, target_node_id: "stop", source_port: 0, target_port: 0, port_type });
    const stopped = async (edges: object[], over: object = {}) => {
      runWorkflowIr.mockRejectedValue(new api.ApiError(`The code stopped with an error: ${WHY}`, 422, undefined, { run_id: "r-9", failed_node_id: "stop" }));
      getRun.mockResolvedValue({ status: "error", steps: [{ ...ran("row", "error"), continued: true }, ran("stop", "error")] } as api.RunDetail);
      act(() => useWorkflow.setState({ workflowJson: { ...DRAFT, nodes: [...DRAFT.nodes, stop], edges } }));
      return running(FIRST_RUN, over);
    };

    it("gives the reason alone, and leads to the step whose failure led there", async () => {
      const onOpenStep = await stopped([edge("row", "error")]);
      expect(await screen.findByText(WHY)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: stop.name })).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Add to the lead sheet" }));
      expect(onOpenStep).toHaveBeenCalledWith("row");
    });

    it.each([
      ["a run comes there without a failure too", [edge("row", "error"), edge("post", "main")]],
      ["the failure of either of two leads there", [edge("row", "error"), edge("post", "error")]],
      ["it stands on the way itself", [edge("row", "main")]],
    ])("leads to the code step where %s", async (_, edges) => {
      await stopped(edges);
      expect(await screen.findByText(WHY)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: stop.name })).toBeInTheDocument();
    });

    it("leads to a step of another kind that failed there itself", async () => {
      const mail = { ...stop, name: "Tell me it failed", node_type: "slack.send_channel_message" };
      runWorkflowIr.mockRejectedValue(new api.ApiError(`${mail.node_type} failed: not_in_channel`, 422, undefined, { run_id: "r-9", failed_node_id: "stop" }));
      getRun.mockResolvedValue({ status: "error", steps: [{ ...ran("row", "error"), continued: true }, ran("stop", "error")] } as api.RunDetail);
      act(() => useWorkflow.setState({ workflowJson: { ...DRAFT, nodes: [...DRAFT.nodes, mail], edges: [edge("row", "error")] } }));
      await running();
      expect(await screen.findByText("not_in_channel")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: mail.name })).toBeInTheDocument();
    });

    it("says it as anywhere else for a workflow no template tells of", async () => {
      await stopped([edge("row", "error")], { templateSlug: null });
      expect(await screen.findByText(`The code stopped with an error: ${WHY}`)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: stop.name })).toBeInTheDocument();
    });
  });

  it.each([
    ["leaves out the steps that weren't needed where the run says what it came to", { note: "No new leads." }, ["Added a row to Website leads"]],
    ["names them where it doesn't", {}, ["Added a row to Website leads", "“Tell the team” didn't run"]],
  ])("%s", async (_, returned, said) => {
    runWorkflowIr.mockResolvedValue({ outputs: { row: returned } });
    getRun.mockResolvedValue({ status: "completed", steps: [ran("row")] } as api.RunDetail);
    await running({ ...FIRST_RUN, result: { says: "It is there.", from: { node_id: "row", field: "note" } } });
    await waitFor(async () => expect(await lines()).toEqual(said));
    expect(screen.queryAllByText("No new leads.")).toHaveLength(said.length === 1 ? 1 : 0);
  });

  it.each([
    ["says that nothing was done before the first step failed", DRAFT.nodes, 1],
    ["doesn't say so with steps of the person's own, which it can't speak for", [...DRAFT.nodes, { id: "mine", node_type: "http.send_request", parameters: {} }], 0],
  ])("%s", async (_, nodes, said) => {
    runWorkflowIr.mockRejectedValue(new api.ApiError("no access", 422, undefined, { run_id: "r-9", failed_node_id: "row" }));
    getRun.mockResolvedValue({ status: "error", steps: [ran("row", "error")] } as api.RunDetail);
    drafted(nodes);
    await running();
    await screen.findByText("no access");
    expect(screen.queryAllByText("Nothing was done before that.")).toHaveLength(said);
    expect(screen.queryByText("Another run does this again.")).toBeNull();
  });

  it("shows what was returned, as anywhere else, where its history can't be asked", async () => {
    getRun.mockRejectedValue(new Error("offline"));
    await running();
    expect(await screen.findByText(/updatedRows/)).toBeVisible();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("tells of a run only, never of a dry run", async () => {
    await running();
    await screen.findByText(NEXT);
    expect(screen.queryByText("Another run does this again.")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Dry run" }));
    await screen.findByText("Dry run complete");
    expect(screen.queryByText(NEXT)).toBeNull();
    expect(within(document.body).queryByText(/Added a row/)).toBeNull();
  });
});

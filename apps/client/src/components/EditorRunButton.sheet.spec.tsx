import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as templatesApi from "@/api/templates";
import EditorRunButton from "@/components/EditorRunButton";
import { useMadeSheets } from "@/store/useMadeSheets";
import { reloadStepAccounts } from "@/store/useStepAccounts";
import { useStepSamples } from "@/store/useStepSamples";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  runWorkflowIr: vi.fn(),
  testStep: vi.fn(),
  listNodeTypes: vi.fn(),
  loadNodeTypeOptions: vi.fn(),
  runAsAccounts: vi.fn(),
}));
vi.mock("@/api/templates", async (importOriginal) => ({ ...(await importOriginal<typeof templatesApi>()), getTemplate: vi.fn() }));

const testStep = vi.mocked(api.testStep);

const NOTE = "The sheet your leads go to.";
const DRAFT = {
  name: "Never miss a website lead",
  nodes: [
    { id: "form", name: "Website form", node_type: "orchestr:webhook", parameters: {} },
    { id: "row", name: "Add to the lead sheet", node_type: "sheets.insert_row", parameters: { spreadsheetId: "", range: "A:D" } },
  ],
  edges: [],
};
const COLUMNS = ["Name", "Email", "Message", "Page"];
const MAKE = { title: "Website leads", columns: COLUMNS };
const URL = "https://docs.google.com/spreadsheets/d/new-1/edit";

const paramsOf = (id: string) => (useWorkflow.getState().workflowJson!.nodes as typeof DRAFT.nodes).find((n) => n.id === id)!.parameters as Record<string, unknown>;
const made = (outputs: Record<string, unknown>) => ({ outputs: { sheet: outputs } }) as unknown as Awaited<ReturnType<typeof api.testStep>>;
const maker = () => screen.queryByRole("button", { name: "Make a sheet for me" });
const press = async () => userEvent.click(maker()!);

let nth = 0;
const open = async (make: object | null = MAKE, options: api.DropdownOption[] = [{ label: "Budget", value: "s-2" }]) => {
  vi.mocked(api.loadNodeTypeOptions).mockResolvedValue({ options, disabled: false });
  vi.mocked(templatesApi.getTemplate).mockResolvedValue({
    workflow: DRAFT,
    first_run: { does: [{ node_id: "row", says: "Adds a row to your sheet" }] },
    setup: [{ node_id: "row", field: "spreadsheetId", note: NOTE, blocks_save: true, ...(make ? { make } : {}) }],
  } as unknown as templatesApi.TemplateDetail);
  useWorkflow.setState({ templateSlug: `sheet-${++nth}`, ranForReal: false });
  render(<EditorRunButton onOpenStep={vi.fn()} />);
  await act(async () => {});
  await userEvent.click(screen.getByRole("button", { name: "Run" }));
  await screen.findByRole("dialog", { name: "Run once, for real" });
  await screen.findByText(NOTE);
  await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
};

beforeEach(() => {
  vi.clearAllMocks();
  useMadeSheets.setState({}, true);
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
  useWorkflow.getState().resumeDraftIr(DRAFT);
  testStep.mockImplementation(async ({ node_type }) => made(node_type === "sheets.create_spreadsheet" ? { spreadsheetId: "new-1", title: "Website leads" } : { updatedRows: 1 }));
  vi.mocked(api.listNodeTypes).mockResolvedValue({
    node_types: [
      { type: "sheets.insert_row", category: "sheets", parameters: { spreadsheetId: { type: "DROPDOWN", label: "Spreadsheet", required: true }, range: { type: "SHORT_TEXT", label: "Range" } } },
    ] as unknown as api.NodeTypeEntry[],
  });
  vi.mocked(api.runAsAccounts).mockResolvedValue({
    steps: [{ node_id: "row", node_name: "Add to the lead sheet", app: "sheets", state: "only", connection_id: "conn-sheets", message: null } as api.StepAccount],
  });
});

describe("Make a sheet for me", () => {
  it("says before the press what it makes and where, then makes one with its headings and chooses it", async () => {
    await open();
    expect(screen.getByText("Creates “Website leads” in your Google Drive.")).toBeInTheDocument();
    expect(testStep).not.toHaveBeenCalled();

    await press();
    await waitFor(() => expect(paramsOf("row").spreadsheetId).toBe("new-1"));
    expect(testStep.mock.calls.map(([node]) => [node.node_type, node.parameters])).toEqual([
      ["sheets.create_spreadsheet", { title: "Website leads", connectionId: "conn-sheets" }],
      ["sheets.insert_row", { spreadsheetId: "new-1", range: "A:D", values: [COLUMNS], connectionId: "conn-sheets" }],
    ]);
    expect(screen.getByRole("combobox", { name: "Spreadsheet" })).toHaveDisplayValue("Website leads");
    expect(screen.getByText(/“Website leads” is in your Google Drive/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open it" })).toHaveAttribute("href", URL);
    expect(maker()).toBeNull();
    expect(screen.getByRole("button", { name: "Run now" })).toBeEnabled();
  });

  it("puts the template's example rows under the headings, and says so before", async () => {
    const rows = [["Ada", "ada@example.com"], ["Ben", "ben@example.com"], ["Cleo", "cleo@example.com"]];
    await open({ ...MAKE, rows });
    expect(screen.getByText("Creates “Website leads” in your Google Drive, with 3 example rows.")).toBeInTheDocument();
    await press();
    await waitFor(() => expect(testStep).toHaveBeenCalledTimes(2));
    expect(testStep.mock.calls[1]![0].parameters).toMatchObject({ values: [COLUMNS, ...rows] });
  });

  it("is there for somebody without a single sheet", async () => {
    await open(MAKE, []);
    await press();
    await waitFor(() => expect(paramsOf("row").spreadsheetId).toBe("new-1"));
    expect(screen.getByRole("combobox", { name: "Spreadsheet" })).toHaveDisplayValue("Website leads");
    // The button pressed is gone.
    expect(screen.getByRole("combobox", { name: "Spreadsheet" })).toHaveFocus();
  });

  it("stands above the list, and is there before the list is", async () => {
    await open();
    const list = screen.getByRole("combobox", { name: "Spreadsheet" });
    expect(maker()!.compareDocumentPosition(list)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    await userEvent.keyboard("{Escape}");
    vi.mocked(api.loadNodeTypeOptions).mockReturnValue(new Promise(() => {}));
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByText("Loading…")).toBeInTheDocument();
    expect(maker()).toBeInTheDocument();
  });

  it("is only there where the template says which sheet to make", async () => {
    await open(null);
    expect(maker()).toBeNull();
  });

  it("makes one sheet however often it is pressed, also from a window opened again meanwhile", async () => {
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.testStep>>>();
    testStep.mockReturnValueOnce(answer.promise);
    await open();
    await userEvent.dblClick(maker()!);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByText("Making “Website leads” in your Google Drive…");
    await press();
    expect(testStep).toHaveBeenCalledTimes(1);

    await act(async () => answer.resolve(made({ spreadsheetId: "new-1", title: "Website leads" })));
    await waitFor(() => expect(paramsOf("row").spreadsheetId).toBe("new-1"));
    expect(testStep.mock.calls.filter(([node]) => node.node_type === "sheets.create_spreadsheet")).toHaveLength(1);
    expect(maker()).toBeNull();
  });

  it("isn't chosen in another workflow opened meanwhile", async () => {
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.testStep>>>();
    testStep.mockReturnValueOnce(answer.promise);
    await open();
    await press();
    act(() => useWorkflow.setState({ workflowId: "wf-other" }));
    await act(async () => answer.resolve(made({ spreadsheetId: "new-1", title: "Website leads" })));
    await waitFor(() => expect(testStep).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(paramsOf("row").spreadsheetId).toBe("");
  });

  it("leaves a sheet picked meanwhile where it is, with the new one in the list", async () => {
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.testStep>>>();
    testStep.mockReturnValueOnce(answer.promise);
    await open();
    await press();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Spreadsheet" }), "Budget");
    await act(async () => answer.resolve(made({ spreadsheetId: "new-1", title: "Website leads" })));
    expect(await screen.findByRole("option", { name: "Website leads" })).toBeInTheDocument();
    expect(paramsOf("row").spreadsheetId).toBe("s-2");
  });

  it("makes one more for another account, whose list doesn't have the first", async () => {
    await open();
    await press();
    await waitFor(() => expect(paramsOf("row").spreadsheetId).toBe("new-1"));
    vi.mocked(api.runAsAccounts).mockResolvedValue({
      steps: [{ node_id: "row", node_name: "Add to the lead sheet", app: "sheets", state: "only", connection_id: "conn-other", message: null } as api.StepAccount],
    });
    act(() => void reloadStepAccounts());
    expect(await screen.findByText(/This account's list doesn't have this one/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open it" })).toBeNull();
    testStep.mockImplementation(async () => made({ spreadsheetId: "new-2", title: "Website leads" }));
    await press();
    await waitFor(() => expect(paramsOf("row").spreadsheetId).toBe("new-2"));
    expect(testStep.mock.calls.at(-1)![0].parameters).toMatchObject({ connectionId: "conn-other" });
    expect(screen.queryByText(/This account's list doesn't have this one/)).toBeNull();
  });

  it("chooses a sheet whose headings couldn't be written, and says which are missing", async () => {
    testStep.mockImplementation(async ({ node_type }) => {
      if (node_type === "sheets.insert_row") throw new api.ApiError("sheets.insert_row failed: busy", 422);
      return made({ spreadsheetId: "new-1", title: "Website leads" });
    });
    await open();
    await press();
    expect(await screen.findByText("Its headings couldn't be written. Put Name, Email, Message and Page in its first row.")).toBeInTheDocument();
    expect(paramsOf("row").spreadsheetId).toBe("new-1");
    expect(maker()).toBeNull();
  });

  it("says that the month's app actions are used up, that no sheet was made, and can be pressed again", async () => {
    const limit = "App action limit reached: 50 of 50 used. Resets January 1 (UTC).";
    testStep.mockRejectedValueOnce(new api.ApiError(`sheets.create_spreadsheet failed: ${limit}`, 429, "composio_monthly_limit"));
    await open();
    await press();
    expect(await screen.findByText(`No sheet was made. ${limit}`)).toBeInTheDocument();
    expect(paramsOf("row").spreadsheetId).toBe("");
    await press();
    await waitFor(() => expect(paramsOf("row").spreadsheetId).toBe("new-1"));
  });

  it.each([
    ["the app's error", () => Promise.reject(new api.ApiError("sheets.create_spreadsheet failed: it took too long", 422)), /It took too long|it took too long\./],
    ["a lost connection", () => Promise.reject(new Error("Can't reach the Sarati server.")), /Can't reach the Sarati server\./],
    ["an answer without a sheet", () => Promise.resolve(made({ title: "Website leads" })), /It isn't clear/],
  ])("sends the person to look in their Drive after %s, and makes another only then", async (_, answer, why) => {
    testStep.mockImplementationOnce(answer);
    await open();
    await press();
    expect(await screen.findByText(/It isn't clear whether “Website leads” was made/)).toHaveTextContent(why);
    expect(maker()).toBeNull();
    expect(paramsOf("row").spreadsheetId).toBe("");

    const look = within(screen.getByRole("dialog")).getByRole("link", { name: "Look in your Google Drive first" });
    expect(look).toHaveAttribute("href", "https://drive.google.com/drive/recent");
    look.addEventListener("click", (e) => e.preventDefault());
    await userEvent.click(look);
    await press();
    await waitFor(() => expect(paramsOf("row").spreadsheetId).toBe("new-1"));
  });
});

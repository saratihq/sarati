import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as templatesApi from "@/api/templates";
import EditorRunButton from "@/components/EditorRunButton";
import { keyAppIn } from "@/lib/byoConnect";
import { connectAppWithFeedback } from "@/lib/managedConnect";
import { useStepSamples } from "@/store/useStepSamples";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  runWorkflowIr: vi.fn(),
  listNodeTypes: vi.fn(),
  loadNodeTypeOptions: vi.fn(),
  runAsAccounts: vi.fn(),
}));
vi.mock("@/api/templates", async (importOriginal) => ({ ...(await importOriginal<typeof templatesApi>()), getTemplate: vi.fn() }));
vi.mock("@/lib/managedConnect", async (importOriginal) => ({ ...(await importOriginal<object>()), connectAppWithFeedback: vi.fn() }));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({ ...(await importOriginal<object>()), keyAppIn: vi.fn(async () => null) }));

const runWorkflowIr = vi.mocked(api.runWorkflowIr);
const loadOptions = vi.mocked(api.loadNodeTypeOptions);
const getTemplate = vi.mocked(templatesApi.getTemplate);

const SHEET_NOTE = "The sheet your leads go to. Name its first four columns Name, Email, Message and Page.";
const CHANNEL_NOTE = "The channel where your team should hear of a new lead.";
const START = { name: "Sara Khan" };
const LATER = "Real leads come in once you publish.";
const BLANK = {
  name: "Never miss a website lead",
  nodes: [
    { id: "form", name: "Website form", node_type: "orchestr:webhook", parameters: {} },
    { id: "row", name: "Add to the lead sheet", node_type: "sheets.insert_row", parameters: { spreadsheetId: "", range: "A:D" } },
    { id: "post", name: "Tell the team", node_type: "slack.send_channel_message", parameters: { channel: "", text: "New lead" } },
  ],
  edges: [],
};
const POSTS = { node_id: "post", says: "Sends a message to {where}", where: { field: "channel", unnamed: "the channel you picked" } };
const TEMPLATE = {
  workflow: BLANK,
  first_run: {
    start: START,
    begins: { says: "Starts with an example lead." },
    does: [{ node_id: "row", says: "Adds a row to {where} in your Google Sheet", where: { field: "range", unnamed: "the first tab" } }, POSTS],
    later: LATER,
  },
  setup: [
    { node_id: "row", field: "spreadsheetId", note: SHEET_NOTE, blocks_save: true },
    { node_id: "post", field: "channel", note: CHANNEL_NOTE, blocks_save: true },
  ],
};
const LISTS: Record<string, api.DropdownOption[]> = {
  spreadsheetId: [{ label: "Website leads", value: "s-1" }, { label: "Budget", value: "s-2" }],
  channel: [{ label: "#sales", value: "C012" }],
};
const SEVERAL = '"Tell the team" can run as 2 accounts.';

const paramsOf = (id: string) => (useWorkflow.getState().workflowJson!.nodes as typeof BLANK.nodes).find((n) => n.id === id)!.parameters as Record<string, unknown>;
const accounts = (states: Record<string, api.StepAccountState>) =>
  vi.mocked(api.runAsAccounts).mockResolvedValue({
    steps: [["row", "sheets", "Add to the lead sheet"], ["post", "slack", "Tell the team"]].map(([node_id, app, node_name]) => {
      const state = states[app!] ?? "only";
      return { node_id, node_name, app, state, connection_id: state === "only" ? `conn-${app}` : null, message: state === "only" ? null : SEVERAL } as api.StepAccount;
    }),
  });

// Each template is asked for once, so every test brings one of its own.
let nth = 0;
const come = (template: object = TEMPLATE) => {
  getTemplate.mockResolvedValue(template as templatesApi.TemplateDetail);
  useWorkflow.setState({ templateSlug: `blank-${++nth}` });
};
const button = (name: string) => screen.getByRole("button", { name });
const opened = async (over: object = {}, template: object = TEMPLATE) => {
  come(template);
  useWorkflow.setState({ ranForReal: false, ...over });
  const onOpenStep = vi.fn();
  render(<EditorRunButton onOpenStep={onOpenStep} />);
  await waitFor(() => expect(button("Dry run")).toBeDisabled());
  await act(async () => {});
  expect(button("Run")).toBeEnabled();
  return onOpenStep;
};
const press = async () => {
  await userEvent.click(button("Run"));
  return screen.findByRole("dialog", { name: "Run once, for real" });
};
const blue = () => within(screen.getByRole("dialog")).getAllByRole("button").at(-1)!;
/** The list, once it is there to pick from. */
const list = (name: string) =>
  waitFor(() => {
    const found = screen.getByRole("combobox", { name });
    expect(found).toBeEnabled();
    return found;
  });
const lines = () => within(screen.getByRole("dialog")).getAllByRole("listitem").map((li) => li.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
  useWorkflow.getState().resumeDraftIr(BLANK);
  vi.mocked(connectAppWithFeedback).mockResolvedValue("conn-new");
  runWorkflowIr.mockResolvedValue({ run_id: "r-1", outputs: {} } as api.RunIrResult);
  vi.mocked(api.listNodeTypes).mockResolvedValue({
    node_types: [
      {
        type: "sheets.insert_row",
        parameters: { spreadsheetId: { type: "DROPDOWN", label: "Spreadsheet", required: true }, range: { type: "SHORT_TEXT", label: "Range", required: true } },
      },
      {
        type: "slack.send_channel_message",
        parameters: { channel: { type: "DROPDOWN", label: "Channel", required: true }, text: { type: "LONG_TEXT", label: "Message", required: true } },
      },
    ] as unknown as api.NodeTypeEntry[],
  });
  loadOptions.mockImplementation(async (_, { prop }) => ({ options: LISTS[prop]!, disabled: false }));
  accounts({});
  vi.mocked(keyAppIn).mockResolvedValue(null);
});

describe("the first real Run of a template that leaves blanks", () => {
  it("asks a stranger for one thing after the other, in the order of the steps, and runs only once told to", async () => {
    accounts({ "sheets": "none", slack: "none" });
    await opened();
    const dialog = await press();
    await waitFor(() => expect(blue()).toHaveTextContent("Connect Sheets"));
    expect(within(dialog).queryByRole("combobox")).toBeNull();
    expect(within(dialog).queryByText(SHEET_NOTE)).toBeNull();

    accounts({ slack: "none" });
    await userEvent.click(blue());
    const sheets = await list("Spreadsheet");
    expect(loadOptions).toHaveBeenLastCalledWith("sheets.insert_row", { prop: "spreadsheetId", connection_id: "conn-sheets" });
    expect(sheets).toHaveAccessibleDescription(SHEET_NOTE);
    expect(dialog).toHaveFocus();
    expect(blue()).toHaveTextContent("Run now");
    expect(blue()).toBeDisabled();
    expect(screen.queryByRole("combobox", { name: "Channel" })).toBeNull();

    await userEvent.selectOptions(sheets, "Website leads");
    expect(paramsOf("row")).toEqual({ spreadsheetId: "s-1", range: "A:D" });
    await waitFor(() => expect(blue()).toHaveTextContent("Connect Slack"));
    expect(within(dialog).getByText("Slack isn't connected yet.")).toBeInTheDocument();
    expect(await list("Spreadsheet")).toHaveDisplayValue("Website leads");

    accounts({});
    await userEvent.click(blue());
    expect(await list("Channel")).toHaveAccessibleDescription(CHANNEL_NOTE);
    expect(lines()[1]).toContain("Sends a message to the channel you pick");
    expect(blue()).toBeDisabled();
    await userEvent.selectOptions(await list("Channel"), "#sales");
    await waitFor(() => expect(blue()).toBeEnabled());
    expect(await within(dialog).findByText("#sales", { selector: "strong" })).toBeInTheDocument();
    expect(within(dialog).getByText(LATER)).toBeInTheDocument();
    expect(runWorkflowIr).not.toHaveBeenCalled();

    await userEvent.click(blue());
    expect(runWorkflowIr).toHaveBeenCalledTimes(1);
    expect(runWorkflowIr.mock.calls[0]!.slice(0, 2)).toEqual([useWorkflow.getState().workflowJson, START]);
  });

  describe("until Run is pressed", () => {
    const blueRun = () => button("Run").getAttribute("data-variant") === "ai";
    const fillAll = async () => {
      act(() => {
        useWorkflow.getState().updateIrNode("row", { parameters: { spreadsheetId: "s-1", range: "A:D" } });
        useWorkflow.getState().updateIrNode("post", { parameters: { channel: "C012", text: "Hi" } });
      });
      await waitFor(() => expect(button("Dry run")).toBeEnabled());
    };

    it("is the one blue button of the template's draft, and as anywhere else from then on", async () => {
      await opened();
      expect(blueRun()).toBe(true);
      await press();
      expect(blueRun()).toBe(false);
      await userEvent.keyboard("{Escape}");
      expect(blueRun()).toBe(false);
    });

    it("isn't blue while it is grey", async () => {
      await opened();
      act(() => useWorkflow.getState().updateIrNode("post", { parameters: { channel: "C012", text: "" } }));
      await waitFor(() => expect(button("Run")).toBeDisabled());
      expect(blueRun()).toBe(false);
    });

    it("stays blue after a dry run, which is no Run", async () => {
      await opened();
      await fillAll();
      await userEvent.click(button("Dry run"));
      await waitFor(() => expect(runWorkflowIr).toHaveBeenCalled());
      await waitFor(() => expect(blueRun()).toBe(true));
    });

    it.each([
      ["from no template", { templateSlug: null }],
      ["that is saved", { workflowId: "wf-1" }],
    ])("isn't blue in a workflow %s", async (_, over) => {
      await opened();
      await fillAll();
      expect(blueRun()).toBe(true);
      act(() => useWorkflow.setState(over));
      expect(button("Run")).toBeEnabled();
      expect(blueRun()).toBe(false);
    });
  });

  it("stays open under the form for an app's key, whose Escape is its own", async () => {
    accounts({ sheets: "none" });
    vi.mocked(keyAppIn).mockResolvedValue({ slug: "sheets", name: "Sheets", scheme: { type: "apiKey", in: "header", name: "x-key", prefix: "" } });
    await opened();
    const dialog = await press();
    await waitFor(() => expect(blue()).toHaveTextContent("Connect Sheets"));
    await userEvent.click(blue());
    expect(await screen.findByRole("dialog", { name: "Connect Sheets" })).toBeInTheDocument();
    expect(connectAppWithFeedback).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Connect Sheets" })).toBeNull();
    expect(dialog).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps what was picked when it is closed, runs nothing, and goes on from there", async () => {
    await opened();
    await press();
    await userEvent.selectOptions(await list("Spreadsheet"), "Budget");
    await list("Channel");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(paramsOf("row").spreadsheetId).toBe("s-2");
    expect(useWorkflow.getState().dirty).toBe(true);

    await press();
    expect(await list("Spreadsheet")).toHaveDisplayValue("Budget");
    await userEvent.selectOptions(await list("Spreadsheet"), "Website leads");
    expect(paramsOf("row").spreadsheetId).toBe("s-1");
    expect(await list("Channel")).toHaveDisplayValue("Select…");
    expect(runWorkflowIr).not.toHaveBeenCalled();
  });

  it("asks for a blank that was emptied, though the workflow ran for real before", async () => {
    await opened({ ranForReal: true });
    await press();
    expect(await list("Spreadsheet")).toBeInTheDocument();
    expect(runWorkflowIr).not.toHaveBeenCalled();
  });

  it.each([
    ["a field that is typed", "post", { parameters: { channel: "C012", text: "" } }],
    ["a field the template says nothing of", "row", { parameters: { spreadsheetId: "s-1", range: "" } }],
    ["a step that took the place of the template's", "row", { node_type: "slack.send_channel_message", parameters: { channel: "", text: "Hi" } }],
  ])("leaves Run grey for %s", async (_, id, patch) => {
    await opened();
    act(() => useWorkflow.getState().updateIrNode(id, patch));
    await waitFor(() => expect(button("Run")).toBeDisabled());
    expect(button("Run").title).toMatch(/^Fill \d required fields? before running$/);
  });

  it("leaves Run grey for a blank that is typed, though the template names it", async () => {
    await opened();
    act(() => {
      come({ ...TEMPLATE, setup: [...TEMPLATE.setup, { node_id: "post", field: "text", note: "What your team reads.", blocks_save: true }] });
      useWorkflow.getState().updateIrNode("post", { parameters: { channel: "", text: "" } });
    });
    await waitFor(() => expect(button("Run")).toBeDisabled());
    await act(async () => {});
    expect(button("Run")).toBeDisabled();
  });

  it("says that a list is empty, and looks again once you come back", async () => {
    loadOptions.mockResolvedValue({ options: [], disabled: false });
    await opened();
    const dialog = await press();
    const none = await within(dialog).findByText(/No spreadsheet found\./);
    expect(none).toHaveTextContent("No spreadsheet found. Add one in Sheets, then come back here. Look again");
    const add = within(none).getByRole("link", { name: "Add one in Sheets" });
    expect(add).toHaveAttribute("href", "https://docs.google.com/spreadsheets/");
    expect(add).toHaveAttribute("target", "_blank");
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(within(dialog).getByText(SHEET_NOTE)).toBeInTheDocument();

    loadOptions.mockResolvedValue({ options: LISTS.spreadsheetId!, disabled: false });
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(await screen.findByRole("option", { name: "Budget" })).toBeInTheDocument();
    await act(async () => {});

    // One made meanwhile joins the list; the list stays while it can't be asked for.
    loadOptions.mockResolvedValue({ options: [...LISTS.spreadsheetId!, { label: "Leads 2", value: "s-3" }], disabled: false });
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(await screen.findByRole("option", { name: "Leads 2" })).toBeInTheDocument();
    loadOptions.mockRejectedValue(new Error("down"));
    act(() => void window.dispatchEvent(new Event("focus")));
    await act(async () => {});
    expect(screen.getByRole("option", { name: "Leads 2" })).toBeInTheDocument();
  });

  it("only names an app whose page isn't known", async () => {
    loadOptions.mockImplementation(async (_, { prop }) => ({ options: prop === "channel" ? [] : LISTS[prop]!, disabled: false }));
    await opened();
    await press();
    await userEvent.selectOptions(await list("Spreadsheet"), "Budget");
    const none = await screen.findByText(/No channel found\./);
    expect(none).toHaveTextContent("No channel found. Add one in Slack, then come back here. Look again");
    expect(within(none).queryByRole("link")).toBeNull();
  });

  it("offers another try and the step itself where the list can't be loaded", async () => {
    loadOptions.mockResolvedValue({ options: [], disabled: true, placeholder: "Type a value" });
    const onOpenStep = await opened();
    await press();
    expect(await screen.findByText(/Couldn't load the list\./)).toHaveTextContent("Couldn't load the list. Try again or open the step");
    loadOptions.mockResolvedValue({ options: LISTS.spreadsheetId!, disabled: false });
    await userEvent.click(button("Try again"));
    expect(await list("Spreadsheet")).toHaveFocus();

    loadOptions.mockResolvedValue({ options: [], disabled: true });
    await userEvent.selectOptions(await list("Spreadsheet"), "Budget");
    await screen.findByText(/Couldn't load the list\./);
    await userEvent.click(button("open the step"));
    expect(onOpenStep).toHaveBeenCalledWith("post");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says why the list can't be loaded, where the service does", async () => {
    loadOptions.mockResolvedValue({ options: [], disabled: true, placeholder: "App action limit reached — resets January 1 (UTC)" });
    await opened();
    await press();
    expect(await screen.findByText(/Couldn't load the list\./)).toHaveTextContent(
      "Couldn't load the list. App action limit reached — resets January 1 (UTC). Try again or open the step",
    );
  });

  describe("with an account changed since something was picked", () => {
    const FOREIGN = /This account's list doesn't have this one\./;
    const pickedBefore = async () => {
      act(() => useWorkflow.getState().updateIrNode("row", { parameters: { spreadsheetId: "s-1", range: "A:D" } }));
      act(() => useWorkflow.getState().updateIrNode("post", { parameters: { channel: "C-old", text: "Hi" } }));
      await opened();
      await press();
    };
    const opened = async () => {
      come();
      useWorkflow.setState({ ranForReal: false });
      render(<EditorRunButton onOpenStep={vi.fn()} />);
      await waitFor(() => expect(button("Dry run")).toBeEnabled());
    };

    it("says that the list doesn't have what is picked, and doesn't stand in the way", async () => {
      await pickedBefore();
      expect(await screen.findByText(FOREIGN)).toHaveTextContent("Pick another, unless you typed it yourself.");
      expect(await list("Channel")).toHaveDisplayValue("C-old");
      expect(blue()).toBeEnabled();
      await userEvent.selectOptions(await list("Channel"), "#sales");
      expect(screen.queryByText(FOREIGN)).toBeNull();
    });

    it("says so where the list is empty, too", async () => {
      loadOptions.mockImplementation(async (_, { prop }) => ({ options: prop === "channel" ? [] : LISTS[prop]!, disabled: false }));
      await pickedBefore();
      expect(await screen.findByText(FOREIGN)).toHaveTextContent("Go on only if you typed it yourself.");
    });

    it("says nothing of it while the list isn't there", async () => {
      loadOptions.mockImplementation(async (_, { prop }) => (prop === "channel" ? { options: [], disabled: true } : { options: LISTS[prop]!, disabled: false }));
      await pickedBefore();
      await screen.findByText(/Couldn't load the list\./);
      expect(screen.queryByText(FOREIGN)).toBeNull();
    });
  });

  it("holds the place of a button that connected an app, so a second press there runs nothing", async () => {
    act(() => useWorkflow.getState().updateIrNode("row", { parameters: { spreadsheetId: "s-1", range: "A:D" } }));
    act(() => useWorkflow.getState().updateIrNode("post", { parameters: { channel: "C012", text: "Hi" } }));
    accounts({ slack: "none" });
    come();
    useWorkflow.setState({ ranForReal: false });
    render(<EditorRunButton onOpenStep={vi.fn()} />);
    await waitFor(() => expect(button("Dry run")).toBeEnabled());
    await press();
    await waitFor(() => expect(blue()).toHaveTextContent("Connect Slack"));
    expect(document.querySelector("[data-place-held]")).toBeNull();
    accounts({});
    await userEvent.click(blue());
    await waitFor(() => expect(blue()).toHaveTextContent("Run now"));
    expect(document.querySelector("[data-place-held]")).toBeInTheDocument();
  });

  it("asks for a blank where none of the template's lines is left to say", async () => {
    const reads = { node_id: "row", says: "Reads the list" };
    useWorkflow.getState().reset();
    useWorkflow.getState().resumeDraftIr({ ...BLANK, nodes: BLANK.nodes.slice(0, 2) });
    await opened({}, { ...TEMPLATE, first_run: { does: [{ ...reads, node_id: "gone" }] }, setup: [TEMPLATE.setup[0]!] });
    await press();
    expect(await list("Spreadsheet")).toBeInTheDocument();
    expect(runWorkflowIr).not.toHaveBeenCalled();
  });

  it("opens the step where you have several accounts, and says so", async () => {
    accounts({ slack: "several" });
    const onOpenStep = await opened();
    const dialog = await press();
    await userEvent.selectOptions(await list("Spreadsheet"), "Budget");
    expect(await within(dialog).findByText(SEVERAL)).toBeInTheDocument();
    await userEvent.click(button("Open the step"));
    expect(onOpenStep).toHaveBeenCalledWith("post");
    expect(runWorkflowIr).not.toHaveBeenCalled();
  });

  it("asks for a blank in a step the template says nothing else of, by that step's name", async () => {
    await opened();
    act(() => come({ ...TEMPLATE, first_run: { does: [POSTS] } }));
    await press();
    await list("Spreadsheet");
    expect(lines()[0]).toContain("Add to the lead sheet");
    expect(lines()[1]).toContain("Sends a message to the channel you pick");
  });

  it("lets Run look up a template that couldn't be reached, and is grey once that asks for nothing", async () => {
    come();
    getTemplate.mockRejectedValue(new Error("down"));
    render(<EditorRunButton />);
    await waitFor(() => expect(button("Dry run")).toBeDisabled());
    await userEvent.click(button("Run"));
    expect(await screen.findByText(/Couldn't look up what this workflow starts with/)).toBeInTheDocument();

    getTemplate.mockResolvedValue({ ...TEMPLATE, first_run: null } as unknown as templatesApi.TemplateDetail);
    await userEvent.click(button("Run"));
    await waitFor(() => expect(button("Run")).toBeDisabled());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runWorkflowIr).not.toHaveBeenCalled();
  });

  describe("with a second step that needs the same sheet", () => {
    const twice = () => {
      const again = { id: "answer", name: "Write the answer", node_type: "sheets.insert_row", parameters: { spreadsheetId: "", range: "E:F" } };
      const doc = { ...BLANK, nodes: [...BLANK.nodes.slice(0, 2), again, BLANK.nodes[2]!] };
      vi.mocked(api.runAsAccounts).mockResolvedValue({
        steps: [["row", "sheets"], ["answer", "sheets"], ["post", "slack"]].map(
          ([node_id, app]) => ({ node_id, node_name: node_id, app, state: "only", connection_id: `conn-${app}`, message: null }) as api.StepAccount,
        ),
      });
      useWorkflow.getState().reset();
      useWorkflow.getState().resumeDraftIr(doc);
      return { ...TEMPLATE, workflow: doc, setup: [TEMPLATE.setup[0]!, { node_id: "answer", field: "spreadsheetId", note: "The same sheet once more.", blocks_save: true }, TEMPLATE.setup[1]!] };
    };
    const begin = async () => {
      await opened({}, twice());
      await press();
    };
    const lists = () => screen.getAllByRole("combobox", { name: "Spreadsheet" });

    it("starts its list with the sheet picked above, written into the step, and goes on to what is next", async () => {
      await begin();
      await waitFor(() => expect(lists()[0]).toBeEnabled());
      await userEvent.selectOptions(lists()[0]!, "Budget");
      expect(await list("Channel")).toBeInTheDocument();
      expect(paramsOf("answer")).toEqual({ spreadsheetId: "s-2", range: "E:F" });
      // The step the template says nothing of stands first.
      expect(lists().map((l) => (l as HTMLSelectElement).value)).toEqual(["s-2", "s-2"]);
      expect(runWorkflowIr).not.toHaveBeenCalled();
    });

    it("goes along when the first one changes, until another sheet is picked for it", async () => {
      await begin();
      const [answer, row] = [() => lists()[0]!, () => lists()[1]!];
      await waitFor(() => expect(lists()[0]).toBeEnabled());
      await userEvent.selectOptions(lists()[0]!, "Budget");
      await list("Channel");
      await userEvent.selectOptions(row(), "Website leads");
      expect([paramsOf("row").spreadsheetId, paramsOf("answer").spreadsheetId]).toEqual(["s-1", "s-1"]);

      await userEvent.selectOptions(answer(), "Budget");
      expect([paramsOf("row").spreadsheetId, paramsOf("answer").spreadsheetId]).toEqual(["s-1", "s-2"]);
      act(() => useWorkflow.getState().updateIrNode("row", { parameters: { ...paramsOf("row"), spreadsheetId: "s-2" } }));
      await userEvent.selectOptions(answer(), "Website leads");
      expect([paramsOf("row").spreadsheetId, paramsOf("answer").spreadsheetId]).toEqual(["s-2", "s-1"]);
      await userEvent.selectOptions(row(), "Website leads");
      await userEvent.selectOptions(answer(), "Budget");
      await userEvent.selectOptions(row(), "Budget");
      expect([paramsOf("row").spreadsheetId, paramsOf("answer").spreadsheetId]).toEqual(["s-2", "s-2"]);
    });

    it("starts with nothing where its own list doesn't have that sheet", async () => {
      await begin();
      await waitFor(() => expect(lists()[0]).toBeEnabled());
      loadOptions.mockResolvedValue({ options: [{ label: "Another", value: "s-9" }], disabled: false });
      await userEvent.selectOptions(lists()[0]!, "Budget");
      await screen.findByRole("option", { name: "Another" });
      expect(paramsOf("answer").spreadsheetId).toBe("");
      expect(screen.queryByRole("combobox", { name: "Channel" })).toBeNull();
    });
  });
});

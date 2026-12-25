import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type OrgSummary } from "@/api/client";
import * as variablesApi from "@/api/variables";
import type { Variable } from "@/api/variables";
import VariablesSettings from "@/components/VariablesSettings";
import { toast } from "@/lib/toast";
import { useOrgs } from "@/store/useOrgs";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/api/variables", async (importOriginal) => ({
  ...(await importOriginal<typeof variablesApi>()),
  listVariables: vi.fn(),
  createVariable: vi.fn(),
  changeVariable: vi.fn(),
  deleteVariable: vi.fn(),
}));

const { listVariables, createVariable, changeVariable, deleteVariable } = vi.mocked(variablesApi);
const ENVIRONMENTS = [
  { id: "prod", name: "production" },
  { id: "stag", name: "staging" },
];
const channel: Variable = { name: "channel", type: "text", default_value: "#test", values: { stag: "" } };
const limit: Variable = { name: "limit", type: "number", default_value: 100, values: { prod: 0 } };
const receipts: Variable = { name: "receipts", type: "boolean", default_value: false, values: { prod: true } };
const onStale = vi.fn();

const show = (over: Partial<Parameters<typeof VariablesSettings>[0]> = {}) =>
  render(<VariablesSettings environments={ENVIRONMENTS} canManage lands onStale={onStale} {...over} />);
const row = (name: string) => screen.getByRole("rowheader", { name: new RegExp(`^${name}`) }).closest<HTMLElement>('[role="row"]')!;
const cells = (name: string) => within(row(name)).getAllByRole("cell").map((cell) => cell.textContent);
const field = (place: string) => screen.getByRole("textbox", { name: place });

async function edit(name: string) {
  const user = userEvent.setup();
  show();
  await user.click(await screen.findByRole("button", { name: `Edit ${name}` }));
  return user;
}

async function add() {
  const user = userEvent.setup();
  show();
  await user.click(await screen.findByRole("button", { name: "New variable" }));
  return user;
}

beforeEach(() => {
  vi.clearAllMocks();
  listVariables.mockReset().mockResolvedValue([channel, limit, receipts]);
  createVariable.mockReset();
  changeVariable.mockReset();
  deleteVariable.mockReset().mockResolvedValue(undefined);
  useOrgs.setState({ orgs: [{ id: "o1", name: "Acme", is_personal: false, role: "owner" } as OrgSummary], activeOrgId: "o1" });
});

describe("the list of variables", () => {
  it("tells a value, an empty text and one not set apart, in each place", async () => {
    show();
    expect(await screen.findByRole("table", { name: "Variables" })).toBeInTheDocument();
    expect(cells("channel")).toEqual(["Default#test", "productionnot set", "staging(empty)"]);
    expect(cells("limit")).toEqual(["Default100", "production0", "stagingnot set"]);
    expect(cells("receipts")).toEqual(["Defaultfalse", "productiontrue", "stagingnot set"]);
  });

  it("marks a value of only spaces, which would look like none", async () => {
    listVariables.mockResolvedValue([{ ...channel, default_value: "  " }]);
    show();
    await screen.findByRole("table");
    expect(within(row("channel")).getAllByRole("img", { name: "space" })).toHaveLength(2);
  });

  it("gives four environments a column each, and five a line each", async () => {
    const some = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `e${i}`, name: `env ${i}` }));
    const { rerender } = show({ environments: some(4) });
    await screen.findByRole("table");
    expect(screen.getAllByRole("columnheader").map((head) => head.textContent)).toEqual(["Name", "Default", "env 0", "env 1", "env 2", "env 3"]);
    rerender(<VariablesSettings environments={some(5)} canManage lands onStale={onStale} />);
    expect(screen.queryByRole("columnheader")).not.toBeInTheDocument();
    expect(cells("limit")).toHaveLength(6);
  });

  it("shows a member the values and nothing to change them with", async () => {
    show({ canManage: false });
    await screen.findByRole("table");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("says there are none yet, and to a member who adds them", async () => {
    listVariables.mockResolvedValue([]);
    const { rerender } = show();
    expect(await screen.findByText("No variables yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New variable" })).toBeInTheDocument();
    rerender(<VariablesSettings environments={ENVIRONMENTS} canManage={false} lands onStale={onStale} />);
    expect(screen.getByText("No variables yet. An owner or admin adds them.")).toBeInTheDocument();
  });

  it("says a list that failed to load failed, and loads it again", async () => {
    listVariables.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const user = userEvent.setup();
    show();
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the Sarati server.");
    expect(screen.queryByText(/No variables yet/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("table")).toBeInTheDocument();
  });

  describe("an address that names it", () => {
    const scrolled = vi.fn();
    beforeEach(() => {
      Element.prototype.scrollIntoView = scrolled;
      return () => window.history.replaceState(null, "", "/");
    });

    it("is scrolled to once the list has loaded, and not before", async () => {
      window.history.replaceState(null, "", "/integrations?picker=0#variables");
      const list = Promise.withResolvers<Variable[]>();
      listVariables.mockReturnValue(list.promise);
      show();
      expect(scrolled).not.toHaveBeenCalled();
      await act(async () => list.resolve([channel]));
      expect(scrolled).toHaveBeenCalledOnce();
      expect(scrolled.mock.contexts[0]).toBe(document.getElementById("variables"));
    });

    it("scrolls nowhere for another part of the page, or once the page has been shown", async () => {
      window.history.replaceState(null, "", "/integrations?picker=0#environments");
      const { unmount } = show();
      await screen.findByRole("table");
      unmount();
      window.history.replaceState(null, "", "/integrations?picker=0#variables");
      show({ lands: false });
      await screen.findByRole("table");
      expect(scrolled).not.toHaveBeenCalled();
    });
  });
});

describe("changing a variable", () => {
  it("sends only the values that were changed, and shows what the service answers", async () => {
    changeVariable.mockResolvedValue({ ...channel, values: { prod: "#sales", stag: "" } });
    const user = await edit("channel");
    expect(field("Default")).toHaveFocus();
    expect(field("Default")).toHaveValue("#test");
    expect(field("production")).toHaveAccessibleDescription("not set");
    expect(field("staging")).toHaveAccessibleDescription("empty text");

    await user.type(field("production"), "#sales");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(changeVariable).toHaveBeenCalledExactlyOnceWith("channel", { values: { prod: "#sales" } });
    expect(cells("channel")[1]).toBe("production#sales");
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Saved channel");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit channel" })).toHaveFocus();
  });

  it("sends an empty text where one is set, null where a value is removed, and an emptied text as empty", async () => {
    changeVariable.mockResolvedValue(channel);
    const user = await edit("channel");
    await user.clear(field("Default"));
    await user.click(screen.getByRole("button", { name: "Set production to empty" }));
    await user.click(screen.getByRole("button", { name: "Remove the value for staging" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(changeVariable).toHaveBeenCalledExactlyOnceWith("channel", { default_value: "", values: { prod: "", stag: null } });
  });

  it("keeps a text's line breaks, and saves with Ctrl+Enter from it", async () => {
    changeVariable.mockResolvedValue(channel);
    const user = await edit("channel");
    await user.type(field("Default"), "{Enter}two");
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(changeVariable).toHaveBeenCalledExactlyOnceWith("channel", { default_value: "#test\ntwo" });
  });

  it("sends a number as one, and an emptied one as not set, by Enter", async () => {
    changeVariable.mockResolvedValue(limit);
    const user = await edit("limit");
    await user.clear(field("Default"));
    expect(field("Default")).toHaveAccessibleDescription("not set");
    await user.type(field("staging"), "2.50{Enter}");
    expect(changeVariable).toHaveBeenCalledExactlyOnceWith("limit", { default_value: null, values: { stag: 2.5 } });
  });

  it("holds Save while a number isn't one or can't be kept exactly, and says so at the field", async () => {
    const user = await edit("limit");
    await user.type(field("staging"), "12x");
    expect(field("staging")).toBeInvalid();
    expect(field("staging")).toHaveAccessibleDescription("Not a number. Write it like 1500 or 0.5.");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await user.keyboard("{Enter}");
    await user.clear(field("staging"));
    await user.type(field("staging"), "12345678901234567890");
    expect(field("staging")).toHaveAccessibleDescription("Too long to be kept exactly. Use a text for it.");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(changeVariable).not.toHaveBeenCalled();
  });

  it("sends true and false as such, picked with the arrow keys", async () => {
    changeVariable.mockResolvedValue(receipts);
    const user = await edit("receipts");
    const staging = within(screen.getByRole("radiogroup", { name: "staging" }));
    expect(staging.getByRole("radio", { name: "Not set" })).toBeChecked();
    await user.click(staging.getByRole("radio", { name: "false" }));
    await user.click(within(screen.getByRole("radiogroup", { name: "production" })).getByRole("radio", { name: "Not set" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(changeVariable).toHaveBeenCalledExactlyOnceWith("receipts", { values: { prod: null, stag: false } });
  });

  it("asks the service nothing when nothing was changed", async () => {
    const user = await edit("channel");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(changeVariable).not.toHaveBeenCalled();
  });

  it("says a refusal inside, with a link to every workflow that uses the value, and keeps what was typed", async () => {
    const used_by = [
      { workflow_id: "wf1", workflow_name: "Order intake", environment: "staging" },
      { workflow_id: "wf2", workflow_name: "Refunds", environment: "staging" },
    ];
    changeVariable.mockRejectedValue(new ApiError("in use", 409, "variable_in_use", { used_by }));
    const user = await edit("channel");
    await user.type(field("Default"), "s");
    await user.click(screen.getByRole("button", { name: "Remove the value for staging" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    const refusal = await screen.findByRole("alert");
    expect(refusal).toHaveTextContent(
      "channel is in use by Order intake in staging, Refunds in staging. First make a version live there that doesn't use it.",
    );
    expect(within(refusal).getAllByRole("link").map((link) => [link.getAttribute("href"), link.getAttribute("target")])).toEqual([
      ["/workflows/wf1/overview", "_blank"],
      ["/workflows/wf2/overview", "_blank"],
    ]);
    expect(field("Default")).toHaveValue("#tests");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(onStale).not.toHaveBeenCalled();
  });

  it("loads the list and the environments again when the variable is gone", async () => {
    changeVariable.mockRejectedValue(new ApiError("Variable not found", 404));
    const user = await edit("channel");
    listVariables.mockResolvedValue([limit]);
    await user.type(field("Default"), "s");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Variable not found");
    expect(onStale).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("rowheader", { name: /^channel/ })).not.toBeInTheDocument();
    expect(row("limit")).toBeInTheDocument();
  });

  it("says who reads the values, and in your own workspace only that runs keep them", async () => {
    const user = await edit("channel");
    expect(screen.getByRole("dialog", { name: "channel" })).toHaveAccessibleDescription(
      "Everyone in Acme can read these, and every run keeps a copy. For passwords and keys, use a connection.",
    );
    await user.keyboard("{Escape}");
    act(() => useOrgs.setState({ orgs: [{ id: "p1", name: "Nina", is_personal: true } as OrgSummary], activeOrgId: null }));
    await user.click(screen.getByRole("button", { name: "Edit channel" }));
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
      "Every run keeps a copy of these. For passwords and keys, use a connection.",
    );
  });
});

describe("adding a variable", () => {
  it("sends the name, the type and the values that are set, and lists it by name", async () => {
    createVariable.mockResolvedValue({ name: "desk", type: "number", default_value: 7, values: {} });
    const user = await add();
    expect(field("Name")).toHaveFocus();
    await user.type(field("Name"), "desk");
    await user.type(field("Default"), "7");
    await user.click(screen.getByRole("radio", { name: "Number" }));
    await user.click(screen.getByRole("button", { name: "Add variable" }));
    expect(createVariable).toHaveBeenCalledExactlyOnceWith("desk", "number", { default_value: 7 });
    expect(screen.getAllByRole("rowheader").map((head) => head.textContent)).toEqual([
      "channeltext",
      "desknumber",
      "limitnumber",
      "receiptstrue or false",
    ]);
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Added desk");
    expect(screen.getByRole("button", { name: "New variable" })).toHaveFocus();
  });

  it("holds its button until the name is one, and says what a name is", async () => {
    const user = await add();
    const submit = screen.getByRole("button", { name: "Add variable" });
    expect(submit).toBeDisabled();
    expect(field("Name")).not.toBeInvalid();
    await user.type(field("Name"), "Vip limit");
    expect(field("Name")).toBeInvalid();
    expect(field("Name")).toHaveAccessibleDescription("Small letters, digits and _, a letter first. The name and type can't be changed later.");
    expect(submit).toBeDisabled();
    await user.clear(field("Name"));
    await user.type(field("Name"), "vip_limit");
    expect(submit).toBeEnabled();
  });

  it("keeps everything typed when the name is taken", async () => {
    createVariable.mockRejectedValue(new ApiError("This workspace already has a variable named 'desk'", 409));
    const user = await add();
    await user.type(field("Name"), "desk");
    await user.type(field("staging"), "the staging desk");
    await user.click(screen.getByRole("button", { name: "Add variable" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This workspace already has a variable named 'desk'");
    expect(field("Name")).toHaveValue("desk");
    expect(field("staging")).toHaveValue("the staging desk");
  });
});

describe("deleting a variable", () => {
  it("asks once more, says the values are gone for good, and keeps what was typed on Cancel", async () => {
    const user = await edit("channel");
    await user.type(field("Default"), "ing");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByRole("dialog", { name: "Delete channel?" })).toHaveAccessibleDescription(
      "Its values in every environment are gone for good.",
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(field("Default")).toHaveValue("#testing");
    expect(deleteVariable).not.toHaveBeenCalled();
  });

  it("takes it off the list, also when somebody else deleted it first", async () => {
    deleteVariable.mockRejectedValue(new ApiError("Variable not found", 404));
    const user = await edit("channel");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete variable" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(deleteVariable).toHaveBeenCalledExactlyOnceWith("channel");
    expect(screen.queryByRole("rowheader", { name: /^channel/ })).not.toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Deleted channel");
    expect(screen.getByRole("button", { name: "New variable" })).toHaveFocus();
  });

  it("says which live workflows use it in place of deleting it", async () => {
    const used_by = [{ workflow_id: "wf1", workflow_name: "Order intake", environment: "production" }];
    deleteVariable.mockRejectedValue(new ApiError("in use", 409, "variable_in_use", { used_by }));
    const user = await edit("channel");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete variable" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("channel is in use by Order intake in production.");
    expect(row("channel")).toBeInTheDocument();
  });
});

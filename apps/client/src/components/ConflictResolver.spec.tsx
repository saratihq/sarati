import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError, type ConflictInfo, type MergeResultResponse } from "@/api/client";
import ConflictResolver from "@/components/ConflictResolver";

const fieldConflict = (over: Partial<ConflictInfo> = {}): ConflictInfo =>
  ({
    node_id: "code",
    node_name: "Code",
    kind: "field",
    field_path: "parameters.code",
    deleted_on: null,
    source_value: "theirs",
    target_value: "ours",
    ancestor_value: "original",
    ...over,
  }) as ConflictInfo;

const merged: MergeResultResponse = { status: "merged", merged_version_id: "v9" } as MergeResultResponse;

function setup(conflicts: ConflictInfo[], onResolve = vi.fn().mockResolvedValue(merged)) {
  const onMerged = vi.fn();
  const onCancel = vi.fn();
  render(
    <ConflictResolver
      conflicts={conflicts}
      sourceBranch="lane"
      targetBranch="main"
      onResolve={onResolve}
      onMerged={onMerged}
      onCancel={onCancel}
    />,
  );
  return { onResolve, onMerged, onCancel };
}

const completeButton = () => screen.getByRole("button", { name: /Complete merge/ });

describe("ConflictResolver", () => {
  it("states nothing has merged yet and blocks completing until every conflict is decided", async () => {
    setup([fieldConflict(), fieldConflict({ node_id: "http", node_name: "HTTP", field_path: "parameters.url" })]);
    expect(screen.getByText(/Nothing has merged yet/)).toBeInTheDocument();
    expect(screen.getByText("0 of 2 resolved")).toBeInTheDocument();
    expect(completeButton()).toBeDisabled();
    expect(completeButton()).toHaveAttribute("title", "Choose how to resolve every conflict first");

    await userEvent.click(screen.getAllByRole("radio", { name: /Use theirs/ })[0]);
    expect(screen.getByText("1 of 2 resolved")).toBeInTheDocument();
    expect(completeButton()).toBeDisabled();

    await userEvent.click(screen.getAllByRole("radio", { name: /Use current/ })[1]);
    expect(screen.getByText("2 of 2 resolved")).toBeInTheDocument();
    expect(completeButton()).toBeEnabled();
  });

  it("says two types of one step in words", () => {
    setup([fieldConflict({ field_path: "node_type", source_value: "orchestr:webhook", target_value: "orchestr:schedule", ancestor_value: "orchestr:trigger" })]);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Trigger");
    for (const words of ['"Webhook"', '"Schedule"', '"Manual start"']) expect(screen.getByText(words)).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent(/node_type|orchestr:/);
  });

  it("sends one resolution per conflict, keyed by node and field", async () => {
    const { onResolve, onMerged } = setup([fieldConflict()]);
    await userEvent.click(screen.getByRole("radio", { name: /Use theirs/ }));
    await userEvent.click(completeButton());

    expect(onResolve).toHaveBeenCalledWith([
      { node_id: "code", field_path: "parameters.code", choice: "source" },
    ]);
    expect(onMerged).toHaveBeenCalledWith(expect.objectContaining({ status: "merged", merged_version_id: "v9" }));
  });

  it("keeps a custom value's type by round-tripping it through JSON", async () => {
    const { onResolve } = setup([fieldConflict()]);
    await userEvent.click(screen.getByRole("radio", { name: /Edit/ }));
    const box = screen.getByRole("textbox", { name: "Custom value (JSON)" });
    await userEvent.clear(box);
    await userEvent.type(box, "{{ \"retries\": 3 }");
    await userEvent.click(completeButton());

    expect(onResolve).toHaveBeenCalledWith([
      { node_id: "code", field_path: "parameters.code", choice: "custom", value: { retries: 3 } },
    ]);
  });

  it("says not set for a field with no value, apart from an empty text, and still edits it as JSON", async () => {
    setup([fieldConflict({ source_value: null, target_value: "", ancestor_value: [{ cc: null, note: "null" }] })]);
    const theirs = screen.getByRole("radio", { name: /Use theirs/ });
    expect(theirs).toHaveTextContent(/not set$/);
    expect(screen.getByRole("radio", { name: /Use current/ })).toHaveTextContent(/\(empty\)$/);
    expect(screen.getByText(/Originally/)).toHaveTextContent('[ { "cc": null, "note": "null" } ]');

    await userEvent.click(screen.getByRole("radio", { name: /Edit/ }));
    expect(screen.getByRole("textbox", { name: "Custom value (JSON)" })).toHaveValue("null");
  });

  it("says removed for a side whose key inside a JSON field is gone, and not there where it never was", async () => {
    const at = (over: Partial<ConflictInfo>) => fieldConflict({ field_path: "parameters.data['user.name']", ...over });
    setup([
      at({ source_value: undefined, target_value: "ben", ancestor_value: "ana" }),
      at({ node_id: "http", source_value: null, target_value: undefined, ancestor_value: undefined }),
    ]);
    expect(screen.getAllByText("data › user.name")).toHaveLength(2);
    const [theirs, theirNull] = screen.getAllByRole("radio", { name: /Use theirs/ });
    expect(theirs).toHaveTextContent(/removed$/);
    expect(theirNull).toHaveTextContent(/null$/);
    expect(screen.getAllByRole("radio", { name: /Use current/ })[1]).toHaveTextContent(/not there$/);
    expect(screen.getAllByText(/Originally/)[1]).toHaveTextContent(/not there$/);

    await userEvent.click(screen.getAllByRole("radio", { name: /Edit/ })[0]);
    expect(screen.getByRole("textbox", { name: "Custom value (JSON)" })).toHaveValue('"ben"');
  });

  it("refuses to complete while a custom value is not valid JSON", async () => {
    setup([fieldConflict()]);
    await userEvent.click(screen.getByRole("radio", { name: /Edit/ }));
    const box = screen.getByRole("textbox", { name: "Custom value (JSON)" });
    await userEvent.clear(box);
    await userEvent.type(box, "hello");

    expect(box).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/Not valid JSON/)).toBeInTheDocument();
    expect(screen.getByText("0 of 1 resolved")).toBeInTheDocument();
    expect(completeButton()).toBeDisabled();
  });

  it("names which branch edited and which deleted, from deleted_on", () => {
    setup([
      fieldConflict({ kind: "edit_delete", field_path: null, deleted_on: "source", ancestor_value: undefined }),
    ]);
    expect(screen.getByText(/was edited or connected/)).toHaveTextContent(
      "was edited or connected to something on main and deleted on lane",
    );
    expect(screen.getByRole("radio", { name: /Keep the edited step/ })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Accept the deletion/ })).toHaveTextContent(/The step goes, with its connections\.$/);
  });

  it("hands the focus back to what opened it, and to the page's part it was opened in once that is gone", () => {
    const open = (isOpen: boolean, hasOpener: boolean) => (
      <main>
        {hasOpener && <button type="button">Update</button>}
        {isOpen && <ConflictResolver conflicts={[fieldConflict()]} sourceBranch="lane" targetBranch="main" onResolve={vi.fn()} onMerged={vi.fn()} onCancel={vi.fn()} />}
      </main>
    );
    const { rerender } = render(open(false, true));
    screen.getByRole("button", { name: "Update" }).focus();
    rerender(open(true, true));
    expect(screen.getByRole("dialog")).toHaveFocus();
    rerender(open(false, true));
    expect(screen.getByRole("button", { name: "Update" })).toHaveFocus();
    rerender(open(true, true));
    rerender(open(false, false));
    expect(screen.getByRole("main")).toHaveFocus();
  });

  describe("names the steps a deletion leaves with nothing before them", () => {
    const deletion = (id: string, leads_to: ConflictInfo["leads_to"]) =>
      fieldConflict({ node_id: id, node_name: id, kind: "edit_delete", field_path: null, deleted_on: "source", leads_to });
    const led = (id: string, also_from: string[] = [], unless_picked: Array<{ node_id: string; side: "source" | "target" }> = []) => ({ node_id: id, node_name: `Tell ${id}`, also_from, unless_picked });
    const accept = (at = 0) => screen.getAllByRole("radio", { name: /Accept the deletion/ })[at];

    it("before the person picks, one or several", () => {
      setup([deletion("check", [led("maya")]), deletion("stock", [led("ben"), led("ana")])]);
      expect(accept(0)).toHaveTextContent('connections. "Tell maya" then has nothing before it and runs on every start.');
      expect(accept(1)).toHaveTextContent('connections. "Tell ben" and "Tell ana" then have nothing before them and run on every start.');
    });

    it("on one deletion once the other that led to the same step is accepted, and no longer when that one is kept", async () => {
      setup([deletion("check", [led("maya", ["stock"])]), deletion("stock", [led("maya", ["check"])])]);
      expect(accept(0)).not.toHaveTextContent("Tell maya");
      expect(accept(1)).not.toHaveTextContent("Tell maya");

      await userEvent.click(accept(0));
      expect(accept(1)).toHaveTextContent('"Tell maya" then has nothing before it');
      await userEvent.click(screen.getAllByRole("radio", { name: /Keep the edited step/ })[0]);
      expect(accept(1)).not.toHaveTextContent("Tell maya");
    });

    it("on a step both branches added only while the version without anything else before it is picked", async () => {
      const mail = fieldConflict({ node_id: "mail", node_name: "mail", field_path: null, source_value: { name: "Mail Ben", node_type: "a.b" }, target_value: { name: "Mail Ana", node_type: "a.b" } });
      setup([deletion("check", [led("mail", [], [{ node_id: "mail", side: "target" }])]), mail]);
      expect(accept()).not.toHaveTextContent("Tell mail");
      await userEvent.click(screen.getByRole("radio", { name: /Use theirs/ }));
      expect(accept()).toHaveTextContent('"Tell mail" then has nothing before it');
      await userEvent.click(screen.getByRole("radio", { name: /Use current/ }));
      expect(accept()).not.toHaveTextContent("Tell mail");
    });

    it("not a step whose own deletion is accepted", async () => {
      setup([deletion("check", [led("stock")]), deletion("stock", [])]);
      expect(accept(0)).toHaveTextContent("Tell stock");
      await userEvent.click(accept(1));
      expect(accept(0)).not.toHaveTextContent("Tell stock");
    });
  });

  it("says which step a card and the note are about where two have one name, and only there", () => {
    const mail = (id: string, over: Partial<ConflictInfo>) => fieldConflict({ node_id: id, node_name: "Send email", ...over });
    const next = { node_id: "mail_3", node_name: "Send email", also_from: [], unless_picked: [] };
    setup([
      mail("mail_1", { field_path: "parameters.to" }),
      mail("mail_2", { kind: "edit_delete", field_path: null, deleted_on: "source", leads_to: [next] }),
      fieldConflict(),
    ]);
    expect(screen.getAllByRole("radiogroup").map((group) => group.getAttribute("aria-label"))).toEqual([
      "Resolve Send email (mail_1) · to",
      "Resolve Send email (mail_2)",
      "Resolve Code · code",
    ]);
    expect(screen.getByText("mail_1")).toBeInTheDocument();
    expect(screen.getByText("mail_2")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Accept the deletion/ })).toHaveTextContent('"Send email" (mail_3) then has nothing before it');
    expect(screen.queryByText("code", { selector: ".font-mono" })).not.toBeInTheDocument();
  });

  it("does not report a merge when the server still returns conflicts", async () => {
    const stillConflicting = vi.fn().mockResolvedValue({ status: "conflicts", conflicts: [] } as MergeResultResponse);
    const { onMerged } = setup([fieldConflict()], stillConflicting);
    await userEvent.click(screen.getByRole("radio", { name: /Use theirs/ }));
    await userEvent.click(completeButton());

    expect(onMerged).not.toHaveBeenCalled();
    expect(screen.getByText(/still reports conflicts/)).toBeInTheDocument();
  });

  it("attributes a rejection that names a node to that node's card", async () => {
    const rejects = vi.fn().mockRejectedValue(new Error("Code cannot take a custom value"));
    setup([fieldConflict()], rejects);
    await userEvent.click(screen.getByRole("radio", { name: /Use theirs/ }));
    await userEvent.click(completeButton());

    expect(await screen.findByText("Code cannot take a custom value")).toBeInTheDocument();
  });

  it("keeps a failing-test refusal on the whole merge, even when its text names a node", async () => {
    const refusal = 'Target branch is protected — the pre-merge test is failing. The latest conclusive test of these versions is on review "Code tweaks" (lane → main).';
    const rejects = vi.fn().mockRejectedValue(new ApiError(refusal, 400, "merge_test_failing"));
    setup([fieldConflict()], rejects);
    await userEvent.click(screen.getByRole("radio", { name: /Use theirs/ }));
    await userEvent.click(completeButton());

    expect((await screen.findByText(refusal)).tagName).toBe("SPAN");
  });

  it("offers Complete merge as its one blue primary", () => {
    setup([fieldConflict()]);
    expect(completeButton()).toHaveAttribute("data-variant", "ai");
  });

  it("keeps Tab inside it, never reaching what's behind", async () => {
    const user = userEvent.setup();
    setup([fieldConflict()]);
    const dialog = screen.getByRole("dialog");

    for (let i = 0; i < 8; i++) {
      await user.tab();
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
    await user.tab({ shift: true });
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });

  it("holds Cancel, Complete merge and Escape while it merges, keeping focus on Merging…", async () => {
    const merging = Promise.withResolvers<MergeResultResponse>();
    const user = userEvent.setup();
    const { onResolve, onCancel, onMerged } = setup([fieldConflict()], vi.fn(() => merging.promise));
    await user.click(screen.getByRole("radio", { name: /Use theirs/ }));

    const complete = completeButton();
    act(() => complete.focus());
    await user.keyboard("{Enter}");
    expect(complete).toHaveTextContent("Merging…");
    expect(complete).toHaveFocus();
    expect(complete).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).not.toHaveAttribute("aria-busy");
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();

    await act(async () => merging.resolve(merged));
    expect(onMerged).toHaveBeenCalledWith(merged);
  });

  it("escape cancels without merging", async () => {
    const { onCancel, onResolve } = setup([fieldConflict()]);
    await userEvent.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalled();
    expect(onResolve).not.toHaveBeenCalled();
  });
});

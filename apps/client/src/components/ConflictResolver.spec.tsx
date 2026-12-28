import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError, type ConflictInfo, type MergeResultResponse, type StepLeftAlone } from "@/api/client";
import ConflictResolver from "@/components/ConflictResolver";

const fieldConflict = (over: Partial<ConflictInfo> = {}): ConflictInfo =>
  ({
    node_id: "code",
    node_name: "Code",
    name_shared: false,
    kind: "field",
    field_path: "parameters.code",
    deleted_on: null,
    source_value: "theirs",
    target_value: "ours",
    ancestor_value: "original",
    ...over,
  }) as ConflictInfo;

const merged: MergeResultResponse = { status: "merged", merged_version_id: "v9" } as MergeResultResponse;

function setup(conflicts: ConflictInfo[], onResolve = vi.fn().mockResolvedValue(merged), stepsLeftAlone?: StepLeftAlone[]) {
  const onMerged = vi.fn();
  const onCancel = vi.fn();
  render(
    <ConflictResolver
      conflicts={conflicts}
      stepsLeftAlone={stepsLeftAlone}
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

  it("tells two fields of one step that share a name apart by their paths, on the card and when it is read out", () => {
    const paths = ["name__of", "name_of", "parameters.team_Id", "parameters.team_id"];
    setup([...paths.map((field_path) => fieldConflict({ field_path })), fieldConflict({ node_id: "http", node_name: "HTTP", field_path: "parameters.team_id" })]);
    expect(screen.getAllByRole("radiogroup").map((group) => group.getAttribute("aria-label"))).toEqual([
      "Resolve Code · Name Of (name__of)",
      "Resolve Code · Name Of (name_of)",
      "Resolve Code · Team ID (parameters.team_Id)",
      "Resolve Code · Team ID (parameters.team_id)",
      "Resolve HTTP · Team ID",
    ]);
    for (const path of paths.slice(0, 3)) expect(screen.getByText(path)).toBeInTheDocument();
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
    expect(screen.getAllByText("Data › user.name")).toHaveLength(2);
    const [theirs, theirNull] = screen.getAllByRole("radio", { name: /Use theirs/ });
    expect(theirs).toHaveTextContent(/removed$/);
    expect(theirNull).toHaveTextContent(/null$/);
    expect(screen.getAllByRole("radio", { name: /Use current/ })[1]).toHaveTextContent(/not there$/);
    expect(screen.getAllByText(/Originally/)[1]).toHaveTextContent(/not there$/);

    await userEvent.click(screen.getAllByRole("radio", { name: /Edit/ })[0]);
    expect(screen.getByRole("textbox", { name: "Custom value (JSON)" })).toHaveValue('"ben"');
  });

  it("refuses a step's name longer than a save takes, and only a name", async () => {
    const long = "n".repeat(201);
    const { onResolve } = setup([
      fieldConflict({ field_path: "name", source_value: long }),
      fieldConflict({ field_path: "parameters.name", source_value: long }),
    ]);
    for (const edit of screen.getAllByRole("radio", { name: /Edit/ })) await userEvent.click(edit);
    const [name, parameter] = screen.getAllByRole("textbox", { name: "Custom value (JSON)" });
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(parameter).toHaveAttribute("aria-invalid", "false");
    expect(screen.getByText("A step's name can have at most 200 characters. This one has 201.")).toBeInTheDocument();
    expect(screen.getByText("1 of 2 resolved")).toBeInTheDocument();
    expect(completeButton()).toBeDisabled();

    fireEvent.change(name, { target: { value: JSON.stringify(long.slice(1)) } });
    await userEvent.click(completeButton());
    expect(onResolve.mock.calls[0][0].map(({ value }: { value: string }) => value.length)).toEqual([200, 201]);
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
    // The card's own mark still counts it as open.
    expect(screen.getByText("1", { exact: true })).toBeInTheDocument();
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
    const deletion = (id: string) => fieldConflict({ node_id: id, node_name: id, kind: "edit_delete", field_path: null, deleted_on: "source" });
    const led = (id: string, from: string[], unless_picked: StepLeftAlone["unless_picked"] = []): StepLeftAlone => ({ node_id: id, node_name: `Tell ${id}`, from, unless_picked });
    const open = (conflicts: ConflictInfo[], steps?: StepLeftAlone[]) => setup(conflicts, undefined, steps);
    const accept = (at = 0) => screen.getAllByRole("radio", { name: /Accept the deletion/ })[at];

    it("before the person picks, one or several", () => {
      open([deletion("check"), deletion("stock")], [led("maya", ["check"]), led("ben", ["stock"]), led("ana", ["stock"])]);
      expect(accept(0)).toHaveTextContent('connections. "Tell maya" then has nothing before it and runs on every start.');
      expect(accept(1)).toHaveTextContent('connections. "Tell ben" and "Tell ana" then have nothing before them and run on every start.');
    });

    it("on one deletion once the other that led to the same step is accepted, and no longer when that one is kept", async () => {
      open([deletion("check"), deletion("stock")], [led("maya", ["check", "stock"])]);
      expect(accept(0)).not.toHaveTextContent("Tell maya");
      expect(accept(1)).not.toHaveTextContent("Tell maya");

      await userEvent.click(accept(0));
      expect(accept(1)).toHaveTextContent('"Tell maya" then has nothing before it');
      expect(accept(0)).not.toHaveTextContent("Tell maya");
      await userEvent.click(screen.getAllByRole("radio", { name: /Keep the edited step/ })[0]);
      expect(accept(1)).not.toHaveTextContent("Tell maya");
    });

    it("on every deletion that led to it once all of them are accepted", async () => {
      open([deletion("check"), deletion("stock"), deletion("price")], [led("maya", ["check", "stock", "price"])]);
      await userEvent.click(accept(0));
      for (const at of [0, 1, 2]) expect(accept(at)).not.toHaveTextContent("Tell maya");
      await userEvent.click(accept(1));
      expect(accept(2)).toHaveTextContent('"Tell maya" then has nothing before it');
      await userEvent.click(accept(2));
      for (const at of [0, 1, 2]) expect(accept(at)).toHaveTextContent('"Tell maya" then has nothing before it');
    });

    it("none where the service names none", () => {
      open([deletion("check")]);
      expect(accept()).toHaveTextContent(/The step goes, with its connections\.$/);
    });

    it("on a step both branches added only while the version without anything else before it is picked", async () => {
      const mail = fieldConflict({ node_id: "mail", node_name: "mail", field_path: null, source_value: { name: "Mail Ben", node_type: "a.b" }, target_value: { name: "Mail Ana", node_type: "a.b" } });
      open([deletion("check"), mail], [led("mail", ["check"], [{ node_id: "mail", side: "target" }])]);
      expect(accept()).not.toHaveTextContent("Tell mail");
      await userEvent.click(screen.getByRole("radio", { name: /Use theirs/ }));
      expect(accept()).toHaveTextContent('"Tell mail" then has nothing before it');
      await userEvent.click(screen.getByRole("radio", { name: /Use current/ }));
      expect(accept()).not.toHaveTextContent("Tell mail");
    });

    it("not a step whose own deletion is accepted", async () => {
      open([deletion("check"), deletion("stock")], [led("stock", ["check"])]);
      expect(accept(0)).toHaveTextContent("Tell stock");
      await userEvent.click(accept(1));
      expect(accept(0)).not.toHaveTextContent("Tell stock");
    });
  });

  it("says which step a card and the note are about where two have one name, and only there", () => {
    const mail = (id: string, over: Partial<ConflictInfo>) => fieldConflict({ node_id: id, node_name: "Send email", name_shared: true, ...over });
    const next = { node_id: "mail_3", node_name: "Send email", name_shared: true, from: ["mail_2"], unless_picked: [] };
    const conflicts = [
      mail("mail_1", { field_path: "parameters.to" }),
      mail("mail_2", { kind: "edit_delete", field_path: null, deleted_on: "source" }),
      fieldConflict(),
    ];
    setup(conflicts, undefined, [next]);
    expect(screen.getAllByRole("radiogroup").map((group) => group.getAttribute("aria-label"))).toEqual([
      "Resolve Send email (mail_1) · To",
      "Resolve Send email (mail_2)",
      "Resolve Code · Code",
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

  describe("a refused merge", () => {
    /** Where the reason stands: the label of the card's choices, or `the whole merge`. */
    const refusedAt = async (conflicts: ConflictInfo[], message: string, body?: Record<string, unknown>) => {
      setup(conflicts, vi.fn().mockRejectedValue(new ApiError(message, 422, "resolution_refused", body)));
      for (const theirs of screen.getAllByRole("radio", { name: /Use theirs/ })) await userEvent.click(theirs);
      await userEvent.click(completeButton());
      const reason = await screen.findByText(message);
      const card = screen.getAllByRole("radiogroup").find((choices) => choices.parentElement!.contains(reason));
      return card?.getAttribute("aria-label") ?? "the whole merge";
    };
    const send = fieldConflict({ node_id: "send", node_name: "Send", field_path: "parameters.to" });
    const sendEmail = fieldConflict({ node_id: "send_email", node_name: "Send email", field_path: "name" });

    it.each([
      ["the second of two on one step", [{ ...sendEmail, field_path: "parameters.to" }, sendEmail], sendEmail, "Resolve Send email · Step name"],
      ["a step whose name begins with another's", [send, sendEmail], sendEmail, "Resolve Send email · Step name"],
      ["one of two steps of one name, about the same field", [{ ...sendEmail, node_id: "send", name_shared: true }, { ...sendEmail, name_shared: true }], sendEmail, "Resolve Send email (send_email) · Step name"],
    ])("says why on the card it is about: %s", async (_, conflicts, about, card) => {
      const conflict = { node_id: about.node_id, field_path: about.field_path };
      expect(await refusedAt(conflicts, "The custom choice for 'Send email' (name) has to be a text.", { conflict })).toBe(card);
    });

    it("brings the reason into view on every press, since its card can be far from the button", async () => {
      const seen: (string | null)[] = [];
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        value(this: HTMLElement) { seen.push(this.textContent); },
      });
      try {
        const reason = "The custom choice for 'Send email' (name) has to be a text.";
        await refusedAt([send, sendEmail], reason, { conflict: { node_id: "send_email", field_path: "name" } });
        await userEvent.click(completeButton());
        expect((await screen.findByRole("alert")).textContent).toContain(reason);
        expect(seen.map((text) => text?.trim())).toEqual([reason, reason]);
      } finally {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      }
    });

    it("keeps what was chosen and written on its card while the merge ran", async () => {
      const merging = Promise.withResolvers<MergeResultResponse>();
      const { onResolve } = setup([send, sendEmail], vi.fn(() => merging.promise));
      for (const theirs of screen.getAllByRole("radio", { name: /Use theirs/ })) await userEvent.click(theirs);
      await userEvent.click(completeButton());

      const card = within(screen.getByRole("radiogroup", { name: "Resolve Send email · Step name" }));
      await userEvent.click(card.getByRole("radio", { name: /Edit/ }));
      fireEvent.change(card.getByLabelText("Custom value (JSON)"), { target: { value: '"mine"' } });
      const refusal = new ApiError("Not that one.", 422, "resolution_refused", { conflict: { node_id: "send_email", field_path: "name" } });
      await act(async () => merging.reject(refusal));

      expect(screen.getByRole("alert")).toHaveTextContent("Not that one.");
      expect(card.getByRole("radio", { name: /Edit/ }).getAttribute("aria-checked")).toBe("true");
      expect(card.getByLabelText("Custom value (JSON)")).toHaveValue('"mine"');
      await userEvent.click(completeButton());
      expect(onResolve).toHaveBeenLastCalledWith([
        { node_id: "send", field_path: "parameters.to", choice: "source" },
        { node_id: "send_email", field_path: "name", choice: "custom", value: "mine" },
      ]);
    });

    it("says at the foot what is about the merged workflow, though it names a step that has a card", async () => {
      expect(await refusedAt([send], '"Send" has no "to", so it can\'t run.', { node_id: "send" })).toBe("the whole merge");
    });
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

import { useState } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { guardHeldEnter } from "@/lib/heldEnter";
import { holdEnter } from "@/lib/heldEnter.testing";

const confirmOf = (props: Partial<React.ComponentProps<typeof ConfirmDialog>>) => {
  render(<ConfirmDialog open title="Go ahead?" message="It happens." confirmLabel="Go" onConfirm={vi.fn()} onCancel={vi.fn()} {...props} />);
  return within(screen.getByRole("dialog", { name: "Go ahead?" })).getByRole("button", { name: "Go" });
};

describe("ConfirmDialog: its confirm", () => {
  it("is brand blue when nothing is destroyed", () => {
    expect(confirmOf({})).toHaveAttribute("data-variant", "ai");
  });

  it.each([
    ["destructive", { destructive: true }],
    ["guarded by a typed name", { nameEcho: "Acme" }],
  ])("is solid danger when %s", (_case, props) => {
    expect(confirmOf(props)).toHaveAttribute("data-variant", "destructiveSolid");
  });
});

describe("ConfirmDialog: how it is left", () => {
  it("is an alert dialog when it interrupts, with its mark above the title", () => {
    render(
      <ConfirmDialog
        open
        alert
        lead={{ icon: <svg data-testid="mark" />, tone: "warning" }}
        title="This branch moved on"
        message="Someone committed."
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("alertdialog", { name: "This branch moved on" });
    expect(within(dialog).getByTestId("mark").parentElement).toHaveAttribute("aria-hidden");
    expect(dialog).toHaveAccessibleDescription("Someone committed.");
  });

  it.each([
    ["held off", "disabled"],
    ["gone", "removed"],
  ] as const)("gives focus to the section it was opened in when what opened it is %s", async (_case, how) => {
    function Opens() {
      const [open, setOpen] = useState(false);
      const [done, setDone] = useState(false);
      return (
        <section aria-label="Things">
          {!(how === "removed" && done) && (
            <button type="button" disabled={how === "disabled" && done} onClick={() => setOpen(true)}>
              Delete
            </button>
          )}
          <ConfirmDialog
            open={open}
            title="Delete it?"
            message="It goes."
            confirmLabel="Delete"
            onConfirm={() => {
              setDone(true);
              setOpen(false);
            }}
            onCancel={() => setOpen(false)}
          />
        </section>
      );
    }
    const user = userEvent.setup();
    render(<Opens />);

    await user.tab();
    await user.keyboard("{Enter}");
    expect(within(screen.getByRole("dialog", { name: "Delete it?" })).getByRole("button", { name: "Delete" })).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Things" })).toHaveFocus();
  });

  it("takes neither Escape nor the backdrop as cancel when only its buttons lead out, while Cancel still does", async () => {
    const onCancel = vi.fn();
    const user = userEvent.setup();
    render(
      <ConfirmDialog open dismissible={false} title="Resume?" message="A draft." cancelLabel="Start fresh" onConfirm={vi.fn()} onCancel={onCancel} />,
    );

    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("dialog", { name: "Resume?" }).parentElement!);
    expect(onCancel).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Start fresh" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("holds every button while busy, keeping focus where it is, and takes no Escape", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const alt = vi.fn();
    const user = userEvent.setup();
    render(
      <ConfirmDialog
        open
        busy
        title="Go ahead?"
        message="It happens."
        confirmLabel="Going…"
        alt={{ label: "Discard", onClick: alt, destructive: true }}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    const going = screen.getByRole("button", { name: "Going…" });
    expect(going).toHaveFocus();
    expect(going).toHaveAttribute("aria-busy", "true");
    for (const name of ["Cancel", "Discard"]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("button", { name })).not.toHaveAttribute("aria-busy");
    }

    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    expect(going).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect([onConfirm, onCancel, alt].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
    expect(screen.getByRole("button", { name: "Discard" })).toHaveAttribute("data-variant", "destructive");
  });

  it("marks only its third way out busy when that is what runs, holding the rest", async () => {
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(
      <ConfirmDialog
        open
        busy
        title="Go ahead?"
        message="It happens."
        confirmLabel="Go"
        alt={{ label: "Discarding…", onClick: vi.fn(), destructive: true, running: true }}
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Discarding…" })).toHaveAttribute("aria-busy", "true");
    for (const name of ["Go", "Cancel"]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("button", { name })).not.toHaveAttribute("aria-busy");
    }
    expect(screen.getByRole("button", { name: "Go" })).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("can leave out its cancel button, keeping Escape as the way out", async () => {
    const onCancel = vi.fn();
    const user = userEvent.setup();
    render(<ConfirmDialog open cancelLabel={null} title="Go ahead?" message="It happens." confirmLabel="Go" onConfirm={vi.fn()} onCancel={onCancel} />);

    expect(within(screen.getByRole("dialog")).getAllByRole("button").map((b) => b.textContent)).toEqual(["Go"]);
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe("ConfirmDialog: Tab stays inside while its confirm is held off", () => {
  it.each([
    ["a name to type", { nameEcho: "Acme" }, () => screen.getByPlaceholderText("Acme")],
    ["a field of its own", { confirmDisabled: true, children: <input aria-label="Password" autoFocus /> }, () => screen.getByLabelText("Password")],
  ])("cycles between its field and Cancel, with %s", async (_case, props, fieldOf) => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Behind</button>
        <ConfirmDialog open title="Go ahead?" message="It happens." confirmLabel="Go" onConfirm={vi.fn()} onCancel={vi.fn()} {...props} />
        <button type="button">Also behind</button>
      </>,
    );
    const field = fieldOf();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(field).toHaveFocus();

    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(field).toHaveFocus();
    await user.tab({ shift: true });
    expect(cancel).toHaveFocus();
  });
});

function HoldsItselfOff() {
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button type="button">Behind</button>
      <ConfirmDialog
        open
        title="Go ahead?"
        message="It happens."
        confirmLabel={busy ? "Going..." : "Go"}
        confirmDisabled={busy}
        onConfirm={() => setBusy(true)}
        onCancel={vi.fn()}
      >
        <input aria-label="Password" autoFocus />
      </ConfirmDialog>
      <button type="button">Also behind</button>
    </>
  );
}

const focusAfterHoldOff = {
  "drops to the page": () => expect(document.body).toHaveFocus(),
  "lands on a control behind it, later in the page": () => act(() => screen.getByRole("button", { name: "Also behind" }).focus()),
  "lands on a control behind it, earlier in the page": () => act(() => screen.getByRole("button", { name: "Behind" }).focus()),
};

describe("ConfirmDialog: Tab stays inside once its own confirm holds itself off", () => {
  it.each([
    ["drops to the page", "Tab", "Password"],
    ["drops to the page", "Shift+Tab", "Cancel"],
    ["lands on a control behind it, later in the page", "Tab", "Password"],
    ["lands on a control behind it, earlier in the page", "Shift+Tab", "Cancel"],
  ] as const)("when focus %s, %s goes to %s", async (where, key, landsOn) => {
    const user = userEvent.setup();
    render(<HoldsItselfOff />);
    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Going..." })).toBeDisabled();
    focusAfterHoldOff[where]();

    await user.tab({ shift: key === "Shift+Tab" });
    expect(screen.getByRole("dialog", { name: "Go ahead?" })).toContainElement(document.activeElement as HTMLElement);
    expect(document.activeElement).toHaveAccessibleName(landsOn);
  });

  it("leaves Tab to a modal opened over it", async () => {
    const user = userEvent.setup();
    render(
      <>
        <ConfirmDialog open title="Go ahead?" message="It happens." confirmLabel="Go" onConfirm={vi.fn()} onCancel={vi.fn()} />
        <div role="dialog" aria-modal="true" aria-label="Branch moved">
          <button type="button">Rebase</button>
          <button type="button">Discard</button>
        </div>
      </>,
    );
    act(() => screen.getByRole("button", { name: "Rebase" }).focus());

    await user.tab();
    expect(screen.getByRole("button", { name: "Discard" })).toHaveFocus();
  });
});

function Opener({ onConfirm }: { onConfirm: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Remove
      </button>
      <ConfirmDialog
        open={open}
        title="Go ahead?"
        message="It happens."
        confirmLabel="Go"
        destructive
        onConfirm={() => {
          onConfirm();
          setOpen(false);
        }}
        onCancel={() => setOpen(false)}
      />
    </>
  );
}

describe("ConfirmDialog, under the app's held-Enter guard: a held Enter presses only what it went down on", () => {
  beforeEach(guardHeldEnter);

  it("opens it from its opener but presses nothing in it, while a fresh Enter still confirms", async () => {
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(<Opener onConfirm={onConfirm} />);

    screen.getByRole("button", { name: "Remove" }).focus();
    await user.keyboard("{Enter>}");
    const go = within(screen.getByRole("dialog", { name: "Go ahead?" })).getByRole("button", { name: "Go" });
    expect(go).toHaveFocus();
    holdEnter(6);
    await user.keyboard("{/Enter}");
    expect(onConfirm).not.toHaveBeenCalled();
    expect(go).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("confirms once from its confirm, never pressing the opener focus returns to, so it never opens again", async () => {
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(<Opener onConfirm={onConfirm} />);
    const remove = screen.getByRole("button", { name: "Remove" });

    remove.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter>}");
    expect(remove).toHaveFocus();
    holdEnter(6);
    await user.keyboard("{/Enter}");

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(remove).toHaveFocus();
  });

  it("reaches no Enter handling of what focus moved to either, like a row that opens on Enter", () => {
    const opened = vi.fn();
    const go = confirmOf({ children: <div role="link" tabIndex={0} aria-label="Row" onKeyDown={(e) => e.key === "Enter" && opened()} /> });

    fireEvent.keyDown(go, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(screen.getByRole("link", { name: "Row" }), { key: "Enter", code: "Enter", repeat: true });
    expect(opened).not.toHaveBeenCalled();
  });

  it("lets an Enter held in it repeat where it went down, like in a note field", () => {
    confirmOf({ destructive: true, children: <textarea aria-label="Note" /> });
    const note = screen.getByRole("textbox", { name: "Note" });

    fireEvent.keyDown(note, { key: "Enter", code: "Enter" });
    expect(fireEvent.keyDown(note, { key: "Enter", code: "Enter", repeat: true })).toBe(true);
  });
});

import { StrictMode, useState } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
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

  it("leaves the focus to Cancel when asked to, and keeps its colour", () => {
    expect(confirmOf({ landOnCancel: true })).toHaveAttribute("data-variant", "ai");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });
});

it("ConfirmDialog holds its place for a moment once it is closed, against the second of two quick taps", () => {
  const { unmount } = render(<ConfirmDialog open message="It happens." onConfirm={vi.fn()} onCancel={vi.fn()} />);
  unmount();
  expect(document.querySelector("[data-place-held]")).toBeInTheDocument();
});

describe("ConfirmDialog: wide, for what it shows at length", () => {
  const wide = () =>
    render(
      <>
        <button type="button">Behind</button>
        <ConfirmDialog
          open
          wide="Changes"
          lead={{ icon: <svg data-testid="mark" />, tone: "success" }}
          title="Publish v3"
          message="What changes."
          confirmLabel="Publish v3"
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        >
          <ul aria-label="Steps" />
        </ConfirmDialog>
      </>,
    );

  it("is wider, and scrolls what it shows as a region of that name between a fixed heading and buttons, its mark kept whole", () => {
    wide();
    const dialog = screen.getByRole("dialog", { name: "Publish v3" });
    const changes = within(dialog).getByRole("region", { name: "Changes" });

    expect(dialog).toHaveClass("max-w-[560px]", "max-h-[85vh]");
    expect(changes).toHaveClass("overflow-y-auto", "min-h-0");
    expect(changes).toContainElement(screen.getByRole("list", { name: "Steps" }));
    expect(within(dialog).getByRole("button", { name: "Publish v3" }).closest(".overflow-y-auto")).toBeNull();
    expect(screen.getByTestId("mark").parentElement).toHaveClass("w-9", "h-9", "shrink-0");
  });

  it("lands on its confirm, and Tab and Shift+Tab reach what it shows, so the keyboard can scroll it", async () => {
    const user = userEvent.setup();
    wide();
    const dialog = screen.getByRole("dialog", { name: "Publish v3" });
    const changes = within(dialog).getByRole("region", { name: "Changes" });
    const publish = within(dialog).getByRole("button", { name: "Publish v3" });
    expect(publish).toHaveFocus();

    await user.tab();
    expect(changes).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(changes).toHaveFocus();
    await user.tab({ shift: true });
    expect(publish).toHaveFocus();
  });

  it("stays narrow otherwise, with no region of its own", () => {
    render(
      <ConfirmDialog open title="Go ahead?" message="It happens." onConfirm={vi.fn()} onCancel={vi.fn()}>
        <ul aria-label="Steps" />
      </ConfirmDialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Go ahead?" });
    expect(dialog).toHaveClass("max-w-[400px]");
    expect(within(dialog).queryByRole("region")).not.toBeInTheDocument();
  });
});

function OpensFromSection({ children }: { children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Danger">
      <button type="button" onClick={() => setOpen(true)}>
        Delete
      </button>
      {open && children(() => setOpen(false))}
    </section>
  );
}

function FieldOfItsOwn({ close }: { close: () => void }) {
  const [password, setPassword] = useState("");
  return (
    <ConfirmDialog open title="Confirm it's you" message="Why." confirmLabel="Confirm" confirmDisabled={!password} onConfirm={close} onCancel={close}>
      <input aria-label="Password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
    </ConfirmDialog>
  );
}

describe("ConfirmDialog: in a window lower than it is", () => {
  const long = (more: { contents: number; room: number }) => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(more.contents);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(more.room);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly tell: () => void) {}
        observe = () => this.tell();
        disconnect = () => undefined;
      },
    );
    onTestFinished(() => void vi.unstubAllGlobals());
    render(
      <ConfirmDialog open destructive title="Delete it?" message="It is deleted." consequence="For good." nameEcho="Orders" onConfirm={vi.fn()} onCancel={vi.fn()}>
        <ul aria-label="Steps" />
      </ConfirmDialog>,
    );
    return screen.getByRole("dialog", { name: "Delete it?" });
  };

  it("never outgrows the window: all between its title and its buttons scrolls, as a region the keyboard reaches", async () => {
    const user = userEvent.setup();
    const dialog = long({ contents: 400, room: 120 });
    const between = within(dialog).getByRole("region", { name: "Delete it?" });

    expect(dialog).toHaveClass("max-h-[calc(100dvh-2rem)]", "flex-col");
    expect(between).toHaveClass("overflow-y-auto", "min-h-0");
    for (const inside of [screen.getByText("It is deleted."), screen.getByRole("list"), screen.getByText("For good."), screen.getByRole("textbox")]) expect(between).toContainElement(inside);
    expect(between).not.toContainElement(within(dialog).getByRole("heading"));
    expect(between).not.toContainElement(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.getByRole("textbox")).toHaveFocus();
    await user.tab({ shift: true });
    expect(between).toHaveFocus();
  });

  it("has no such stop while all of it shows", () => {
    const dialog = long({ contents: 120, room: 120 });
    expect(within(dialog).queryByRole("region")).not.toBeInTheDocument();
    expect(dialog.querySelectorAll('[tabindex="0"]')).toHaveLength(0);
  });
});

describe("ConfirmDialog: opened in a low window with a field to type in", () => {
  it.each([
    ["the name to type", undefined, "Orders"],
    ["one it is given", <input key="own" aria-label="Name" autoFocus />, undefined],
  ])("starts at its top with the focus in the field, %s", (_, children, nameEcho) => {
    const focus = HTMLElement.prototype.focus;
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, how) {
      focus.call(this, how);
      const scroller = this.closest(".overflow-y-auto");
      if (scroller && !how?.preventScroll) scroller.scrollTop = 40;
    });
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, to) {
      this.scrollTop = (to as ScrollToOptions).top ?? this.scrollTop;
      return Promise.resolve();
    });
    render(
      <StrictMode>
        <ConfirmDialog open message="Every version goes." nameEcho={nameEcho} onConfirm={vi.fn()} onCancel={vi.fn()}>
          {children}
        </ConfirmDialog>
      </StrictMode>,
    );
    const field = screen.getByRole("textbox");
    expect(field).toHaveFocus();
    expect(field.closest(".overflow-y-auto")!.scrollTop).toBe(0);
  });
});

describe("ConfirmDialog: why what it started failed", () => {
  function Refused({ inConsequence = false, refuse }: { inConsequence?: boolean; refuse: Promise<void> }) {
    const [busy, setBusy] = useState(false);
    const [reason, setReason] = useState<string>();
    const go = async () => {
      setBusy(true);
      await refuse;
      setReason("That isn't your password.");
      setBusy(false);
    };
    return (
      <ConfirmDialog open message="Why." busy={busy} consequence={inConsequence ? reason : undefined} onConfirm={() => void go()} onCancel={vi.fn()}>
        {!inConsequence && reason && <p role="alert">{reason}</p>}
      </ConfirmDialog>
    );
  }

  it.each([
    ["an alert among what it shows", false],
    ["its consequence line", true],
  ])("comes into view once it is no longer busy, as %s", async (_, inConsequence) => {
    const scrolledTo: [string | null, unknown][] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element, how) {
      scrolledTo.push([this.textContent, how]);
      return Promise.resolve();
    });
    let refuse = () => {};
    render(<Refused inConsequence={inConsequence} refuse={new Promise((done) => (refuse = done))} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Confirm" }));
    expect(scrolledTo).toEqual([]);

    await act(async () => refuse());
    expect(screen.getByText("That isn't your password.")).toBeInTheDocument();
    expect(scrolledTo).toEqual([["That isn't your password.", { block: "nearest" }]]);
  });
});

describe("ConfirmDialog: opened with a consequence to name", () => {
  it("starts at its message, not at that line", () => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    render(<ConfirmDialog open message="It is deleted." consequence="For good." onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(scrolled).not.toHaveBeenCalled();
  });
});

describe("ConfirmDialog: growing upwards, for its buttons to stay where they are", () => {
  it("does so from its height once it can be confirmed, and only as far as the window has room", () => {
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
    onTestFinished(() => height.mockRestore());
    const asks = (confirmDisabled: boolean) => <ConfirmDialog open growsUp confirmDisabled={confirmDisabled} message="Sure?" onConfirm={vi.fn()} onCancel={vi.fn()} />;
    const { rerender } = render(asks(true));
    expect(screen.getByRole("dialog").style.translate || "none").toBe("none");
    rerender(asks(false));
    expect(screen.getByRole("dialog").style.translate).toMatch(/clamp\(.*50dvh.*300px.*50dvh/);
  });
});

describe("ConfirmDialog, under StrictMode as in development: opened by keyboard, focus lands where it does in production", () => {
  it("on its typed-name field, which takes what is typed, and goes back to what opened it on Escape", async () => {
    const user = userEvent.setup();
    render(
      <StrictMode>
        <OpensFromSection>
          {(close) => <ConfirmDialog open title="Delete Acme?" message="It goes." nameEcho="Acme" confirmLabel="Delete" onConfirm={close} onCancel={close} />}
        </OpensFromSection>
      </StrictMode>,
    );

    await user.tab();
    await user.keyboard("{Enter}");
    const field = screen.getByPlaceholderText("Acme");
    expect(field).toHaveFocus();
    await user.keyboard("Acme");
    expect(field).toHaveValue("Acme");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Delete" })).toHaveFocus();
  });

  it("on a field of its own that took it, while its confirm is held off", async () => {
    const user = userEvent.setup();
    render(
      <StrictMode>
        <OpensFromSection>{(close) => <FieldOfItsOwn close={close} />}</OpensFromSection>
      </StrictMode>,
    );

    await user.tab();
    await user.keyboard("{Enter}");
    expect(screen.getByLabelText("Password")).toHaveFocus();
    await user.keyboard("hunter2");
    expect(screen.getByLabelText("Password")).toHaveValue("hunter2");
  });

  it("on its confirm when nothing inside took it", async () => {
    const user = userEvent.setup();
    render(
      <StrictMode>
        <OpensFromSection>
          {(close) => <ConfirmDialog open title="Go ahead?" message="It happens." confirmLabel="Go" onConfirm={close} onCancel={close} />}
        </OpensFromSection>
      </StrictMode>,
    );

    await user.tab();
    await user.keyboard("{Enter}");
    expect(within(screen.getByRole("dialog", { name: "Go ahead?" })).getByRole("button", { name: "Go" })).toHaveFocus();
  });
});

describe("ConfirmDialog: a destructive one never lands on what it destroys", () => {
  it("lands on Cancel, ringed, so Enter cancels, with its confirm one Tab on", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    onTestFinished(() => focus.mockRestore());
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(<Opener onConfirm={onConfirm} />);

    await user.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = screen.getByRole("dialog", { name: "Go ahead?" });
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    expect(focus.mock.calls[focus.mock.contexts.lastIndexOf(cancel)]).toEqual([{ focusVisible: true }]);
    await user.tab();
    expect(within(dialog).getByRole("button", { name: "Go" })).toHaveFocus();
    await user.tab({ shift: true });

    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Remove" })).toHaveFocus();
  });

  it("lands on itself when it has no Cancel, so Enter still destroys nothing, with its confirm one Tab on", async () => {
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(<ConfirmDialog open destructive cancelLabel={null} title="Go ahead?" message="It happens." confirmLabel="Go" onConfirm={onConfirm} onCancel={vi.fn()} />);
    const dialog = screen.getByRole("dialog", { name: "Go ahead?" });

    expect(dialog).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onConfirm).not.toHaveBeenCalled();
    await user.tab();
    expect(within(dialog).getByRole("button", { name: "Go" })).toHaveFocus();
  });

  it.each([
    ["its typed-name field when it asks for one", { nameEcho: "Acme" }, () => screen.getByPlaceholderText("Acme")],
    ["a field of its own that took it, like a code to type", { children: <input aria-label="Code" autoFocus /> }, () => screen.getByLabelText("Code")],
  ])("lands on %s, ahead of Cancel", (_case, props, fieldOf) => {
    render(<ConfirmDialog open title="Delete Acme?" message="It goes." destructive confirmLabel="Delete" onConfirm={vi.fn()} onCancel={vi.fn()} {...props} />);

    expect(fieldOf()).toHaveFocus();
  });

  it("lands on its confirm when nothing is destroyed", () => {
    expect(confirmOf({})).toHaveFocus();
  });
});

describe("ConfirmDialog, opened by a pointer: a control focus lands on is ringed, so Enter never presses something unmarked", () => {
  const focusSpy = () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    onTestFinished(() => focus.mockRestore());
    return (el: HTMLElement) => focus.mock.calls[focus.mock.contexts.lastIndexOf(el)];
  };

  it("on its confirm", async () => {
    const user = userEvent.setup();
    render(
      <OpensFromSection>
        {(close) => <ConfirmDialog open title="Publish v2" message="It goes live." confirmLabel="Publish v2" onConfirm={close} onCancel={close} />}
      </OpensFromSection>,
    );
    const focusedWith = focusSpy();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    const publish = within(screen.getByRole("dialog", { name: "Publish v2" })).getByRole("button", { name: "Publish v2" });
    expect(publish).toHaveFocus();
    expect(focusedWith(publish)).toEqual([{ focusVisible: true }]);
  });

  it("on its confirm once it stops holding it off, the dialog itself left unringed until then", async () => {
    function Loads() {
      const [ready, setReady] = useState(false);
      return (
        <ConfirmDialog open title="Confirm it's you" message="Why." confirmLabel="Confirm" confirmDisabled={!ready} onConfirm={vi.fn()} onCancel={vi.fn()}>
          <button type="button" onClick={() => setReady(true)}>
            Loaded
          </button>
        </ConfirmDialog>
      );
    }
    const focusedWith = focusSpy();
    render(<Loads />);
    const dialog = screen.getByRole("dialog", { name: "Confirm it's you" });
    expect(dialog).toHaveFocus();
    expect(focusedWith(dialog)?.[0]).toBeUndefined();

    act(() => within(dialog).getByRole("button", { name: "Loaded" }).click());
    const confirm = within(dialog).getByRole("button", { name: "Confirm" });
    expect(confirm).toHaveFocus();
    expect(focusedWith(confirm)).toEqual([{ focusVisible: true }]);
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
  "drops to the page": () => act(() => (document.activeElement as HTMLElement).blur()),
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

  it("takes focus itself as its confirm holds itself off with focus on it, so the keyboard never drops to the page", async () => {
    const user = userEvent.setup();
    render(<HoldsItselfOff />);
    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");

    expect(screen.getByRole("button", { name: "Going..." })).toBeDisabled();
    expect(screen.getByRole("dialog", { name: "Go ahead?" })).toHaveFocus();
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

  it("opens it from its opener but presses nothing in it, while a fresh Enter still presses what has focus", async () => {
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(<Opener onConfirm={onConfirm} />);

    screen.getByRole("button", { name: "Remove" }).focus();
    await user.keyboard("{Enter>}");
    const dialog = screen.getByRole("dialog", { name: "Go ahead?" });
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    holdEnter(6);
    await user.keyboard("{/Enter}");
    expect(screen.getByRole("dialog", { name: "Go ahead?" })).toBe(dialog);
    expect(cancel).toHaveFocus();

    await user.tab();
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
    await user.tab();
    expect(within(screen.getByRole("dialog", { name: "Go ahead?" })).getByRole("button", { name: "Go" })).toHaveFocus();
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

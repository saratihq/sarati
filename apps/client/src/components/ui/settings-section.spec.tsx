import { useEffect, useRef, useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { create } from "zustand";
import { Button } from "@/components/ui/button";
import { SettingsList, SettingsSection } from "@/components/ui/settings-section";
import { handsFocusBack } from "@/lib/focusReturn";

interface Row {
  name: string;
  removable: boolean;
  /** A link after its buttons, like a row's help. */
  help?: boolean;
}

const useRows = create<{ rows: Row[]; elsewhere: boolean; held: boolean }>(() => ({ rows: [], elsewhere: true, held: false }));
const rowsOf = (...names: string[]) => names.map((name) => ({ name, removable: true }));
const reload = (rows: Row[]) => act(async () => useRows.setState({ rows }));

function Things() {
  const rows = useRows((s) => s.rows);
  const held = useRows((s) => s.held);
  return (
    <SettingsSection id="things" title="Things">
      {rows.length === 0 ? (
        <p>Nothing here yet.</p>
      ) : (
        <SettingsList as="ul">
          {rows.map((row) => (
            <li key={row.name}>
              {row.name}
              <button type="button">Copy {row.name}</button>
              {row.removable && (
                <Button pending={held}>
                  <span>Remove</span> {row.name}
                </Button>
              )}
              {row.help && <a href={`#${row.name}`}>Help on {row.name}</a>}
            </li>
          ))}
        </SettingsList>
      )}
      {useRows((s) => s.elsewhere) && <button type="button">Elsewhere</button>}
    </SettingsSection>
  );
}

const button = (name: string) => screen.getByRole("button", { name });

/** Puts focus on `name` by Tab, as a keyboard does. */
async function tabTo(name: string, user = userEvent.setup()) {
  for (let tabs = 0; tabs < 20 && document.activeElement !== screen.queryByRole("button", { name }); tabs++) await user.tab();
  expect(button(name)).toHaveFocus();
}

beforeEach(() => {
  useRows.setState({ rows: rowsOf("a", "b", "c"), elsewhere: true, held: false });
});

describe("SettingsSection: focus on a control that goes", () => {
  it("moves to the same control in the row that takes its place", async () => {
    render(<Things />);
    await tabTo("Remove b");

    await reload(rowsOf("a", "c"));
    expect(button("Remove c")).toHaveFocus();
  });

  it("moves to the same control in the row before, when the last row goes", async () => {
    render(<Things />);
    await tabTo("Copy c");

    await reload(rowsOf("a", "b"));
    expect(button("Copy b")).toHaveFocus();
  });

  it("moves to the row's first control when only the control goes", async () => {
    render(<Things />);
    await tabTo("Remove b");

    await reload([...rowsOf("a"), { name: "b", removable: false, help: true }, ...rowsOf("c")]);
    expect(button("Copy b")).toHaveFocus();
  });

  it("moves to the section when no row is left, focusable only until Tab leaves it", async () => {
    useRows.setState({ rows: rowsOf("a") });
    const user = userEvent.setup();
    render(<Things />);
    await tabTo("Remove a");

    await reload([]);
    const section = screen.getByRole("region", { name: "Things" });
    expect(section).toHaveFocus();
    expect(section).toHaveAttribute("tabindex", "-1");

    await user.tab();
    expect(button("Elsewhere")).toHaveFocus();
    expect(section).not.toHaveAttribute("tabindex");
  });

  it("moves to the section when a control outside any list goes", async () => {
    render(<Things />);
    await tabTo("Elsewhere");

    await act(async () => useRows.setState({ elsewhere: false }));
    expect(screen.getByRole("region", { name: "Things" })).toHaveFocus();
  });

  it("leaves focus to an effect of the commit that took the control, run as a browser runs it, landing nowhere first", async () => {
    function Issued() {
      const copy = useRef<HTMLButtonElement>(null);
      useEffect(() => copy.current?.focus(), []);
      return (
        <button ref={copy} type="button">
          Copy the key
        </button>
      );
    }
    function Creates({ created }: { created: Promise<void> }) {
      const [issued, setIssued] = useState(false);
      useEffect(() => void created.then(() => setIssued(true)), [created]);
      return <SettingsSection id="keys" title="Keys">{issued ? <Issued /> : <button type="button">Create</button>}</SettingsSection>;
    }
    const created = Promise.withResolvers<void>();
    render(<Creates created={created.promise} />);
    await tabTo("Create");
    const landed: string[] = [];
    const log = (e: FocusEvent) => landed.push((e.target as HTMLElement).textContent ?? "");
    document.addEventListener("focusin", log);
    const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const actScope = scope.IS_REACT_ACT_ENVIRONMENT;
    scope.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      created.resolve();
      await vi.waitFor(() => expect(button("Copy the key")).toHaveFocus());
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      scope.IS_REACT_ACT_ENVIRONMENT = actScope;
      document.removeEventListener("focusin", log);
    }

    expect(landed).toEqual(["Copy the key"]);
  });

  it("leaves focus on the page when the control that went was clicked, so the next key fires nothing", async () => {
    const user = userEvent.setup();
    render(<Things />);
    await user.click(button("Remove b"));
    expect(button("Remove b")).toHaveFocus();
    const pressed = vi.fn();
    document.addEventListener("click", pressed);
    try {
      await reload(rowsOf("a", "c"));
      expect(document.body).toHaveFocus();
      await user.keyboard(" ");
      await user.keyboard("{Enter}");
    } finally {
      document.removeEventListener("click", pressed);
    }
    expect(pressed).not.toHaveBeenCalled();
  });

  it("leaves focus on the page when a click outside the section, like a dialog's confirm, came after the keys", async () => {
    const user = userEvent.setup();
    render(
      <>
        <Things />
        <button type="button">Confirm</button>
      </>,
    );
    await tabTo("Remove b", user);
    await user.click(button("Confirm"));
    act(() => button("Remove b").focus());

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });

  it("still moves focus on when a key, outside the section too, came after the click", async () => {
    const user = userEvent.setup();
    render(
      <>
        <Things />
        <button type="button">Confirm</button>
      </>,
    );
    await user.click(button("Remove b"));
    act(() => button("Confirm").focus());
    await user.keyboard("{Enter}");
    act(() => button("Remove b").focus());

    await reload(rowsOf("a", "c"));
    expect(button("Remove c")).toHaveFocus();
  });

  it.each([
    ["↓, to scroll", "{ArrowDown}"],
    ["Page Down", "{PageDown}"],
    ["⌘R", "{Meta>}r{/Meta}"],
    ["Ctrl+C", "{Control>}c{/Control}"],
    ["Alt+↓", "{Alt>}{ArrowDown}{/Alt}"],
  ])("leaves focus on the page when %s, pressing nothing, came after the click", async (_key, keys) => {
    const user = userEvent.setup();
    render(<Things />);
    await user.click(button("Remove b"));
    await user.keyboard(keys);

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });

  it("leaves focus on the page when Space and Enter on the clicked control, held while it runs, came after the click", async () => {
    const user = userEvent.setup();
    render(<Things />);
    await user.click(button("Remove b"));
    act(() => useRows.setState({ held: true }));
    await user.keyboard(" ");
    await user.keyboard("{Enter}");

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });

  it("still moves focus on when a pointer clicks inside the held control a key pressed", async () => {
    const user = userEvent.setup();
    render(<Things />);
    await tabTo("Remove b", user);
    await user.keyboard("{Enter}");
    act(() => useRows.setState({ held: true }));
    await user.click(within(button("Remove b")).getByText("Remove"));

    await reload(rowsOf("a", "c"));
    expect(button("Remove c")).toHaveFocus();
  });

  it("keeps the click that pressed the control when the window goes away and back after a key", async () => {
    const user = userEvent.setup();
    render(<Things />);
    await user.click(button("Remove b"));
    await user.keyboard("{ArrowDown}");
    const remove = button("Remove b");
    act(() => {
      remove.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      remove.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });

  it.each([
    ["⌘", "{Meta>}k{/Meta}"],
    ["Ctrl", "{Control>}k{/Control}"],
    ["Alt", "{Alt>}k{/Alt}"],
  ])("leaves focus on the page when a shortcut with %s, after a click, put focus on the control", async (_key, keys) => {
    const user = userEvent.setup();
    render(<Things />);
    await user.click(button("Elsewhere"));
    await user.keyboard(keys);
    act(() => button("Remove b").focus());

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });

  it("moves focus on when nothing was pressed yet, as before any input", async () => {
    render(<Things />);
    act(() => button("Remove b").focus());

    await reload(rowsOf("a", "c"));
    expect(button("Remove c")).toHaveFocus();
  });

  it("moves focus on when assistive tech pressed the control, after a click elsewhere", async () => {
    const user = userEvent.setup();
    render(<Things />);
    await user.click(button("Elsewhere"));
    act(() => {
      button("Remove b").focus();
      button("Remove b").click();
    });

    await reload(rowsOf("a", "c"));
    expect(button("Remove c")).toHaveFocus();
  });

  it("lands with its ring shown, as a key's focus does", async () => {
    render(<Things />);
    await tabTo("Remove b");
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    onTestFinished(() => focus.mockRestore());

    await reload(rowsOf("a", "c"));
    expect(button("Remove c")).toHaveFocus();
    expect(focus).toHaveBeenLastCalledWith({ focusVisible: true });
  });

  it("leaves focus where it was moved before the row went", async () => {
    render(<Things />);
    await tabTo("Remove b");
    act(() => button("Elsewhere").focus());

    await reload(rowsOf("a", "c"));
    expect(button("Elsewhere")).toHaveFocus();
  });

  it("leaves focus on the page when it left the control for the page before the control went", async () => {
    render(<Things />);
    await tabTo("Remove b");
    await act(async () => button("Remove b").blur());

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });

  it("leaves focus on the page when it moved on to another section, then to the page, before the control went", async () => {
    render(
      <>
        <Things />
        <SettingsSection id="others" title="Others">
          <button type="button">Other</button>
        </SettingsSection>
      </>,
    );
    await tabTo("Remove b");
    await act(async () => button("Other").focus());
    await act(async () => button("Other").blur());

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });

  it("still moves focus on from a control disabled before it went, which dropped focus to the page", async () => {
    render(<Things />);
    await tabTo("Remove b");
    await act(async () => button("Remove b").setAttribute("disabled", ""));
    expect(document.body).toHaveFocus();

    await reload(rowsOf("a", "c"));
    expect(button("Remove c")).toHaveFocus();
  });

  it("forgets a control that went while focus was elsewhere, so a later change in the section never pulls focus back", async () => {
    render(
      <>
        <Things />
        <button type="button">Outside</button>
      </>,
    );
    await tabTo("Remove b");
    await act(async () => button("Remove b").setAttribute("disabled", ""));
    act(() => button("Outside").focus());
    await reload(rowsOf("a", "c"));
    act(() => button("Outside").blur());

    await act(async () => useRows.setState({ elsewhere: false }));
    expect(document.body).toHaveFocus();
  });

  it("still moves focus on from a control it stayed on while the window was away", async () => {
    render(<Things />);
    await tabTo("Remove b");
    await act(async () => button("Remove b").dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

    await reload(rowsOf("a", "c"));
    expect(button("Remove c")).toHaveFocus();
  });

  it("still moves focus on from a control a key pressed when the window goes away and back while it runs", async () => {
    const user = userEvent.setup();
    render(<Things />);
    await tabTo("Remove b", user);
    await user.keyboard("{Enter}");
    const remove = button("Remove b");
    await act(async () => remove.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    act(() => remove.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));

    await reload(rowsOf("a", "c"));
    expect(button("Remove c")).toHaveFocus();
  });

  it("leaves focus on the page when a pointer, after keys, put focus on the control without pressing it", async () => {
    const user = userEvent.setup();
    render(<Things />);
    await tabTo("Elsewhere", user);
    await user.pointer({ keys: "[MouseLeft>]", target: button("Remove b") });
    expect(button("Remove b")).toHaveFocus();

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });

  it("leaves focus on a control whose load hands it back itself to that load", async () => {
    render(<Things />);
    await tabTo("Remove b");
    handsFocusBack(button("Remove b"));

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });

  it("leaves focus in a dialog a row opened to the dialog", async () => {
    function WithDialog() {
      const rows = useRows((s) => s.rows);
      return (
        <SettingsSection id="things" title="Things">
          <SettingsList>
            {rows.map((row) => (
              <div key={row.name}>
                <div role="dialog" aria-modal="true" aria-label={`About ${row.name}`}>
                  <button type="button">Close {row.name}</button>
                </div>
              </div>
            ))}
          </SettingsList>
        </SettingsSection>
      );
    }
    render(<WithDialog />);
    await tabTo("Close b");

    await reload(rowsOf("a", "c"));
    expect(document.body).toHaveFocus();
  });
});

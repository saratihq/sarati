import { useRef } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { useDialogKeys } from "@/lib/useDialogKeys";

function Dialog() {
  const dialog = useRef<HTMLDivElement>(null);
  useDialogKeys(dialog, vi.fn());
  return (
    <>
      <button type="button">Behind</button>
      <div ref={dialog} role="dialog" aria-modal="true" aria-label="Held parts">
        <div inert>
          <button type="button">Held first</button>
        </div>
        <button type="button">First</button>
        <button type="button">Last</button>
        <div inert>
          <a href="/settings">Held last</a>
        </div>
      </div>
      <button type="button">Also behind</button>
    </>
  );
}

describe("useDialogKeys: what is inert is no stop for Tab", () => {
  it("wraps Tab from the last control it can reach to the first, past an inert one after it", async () => {
    const user = userEvent.setup();
    render(<Dialog />);
    act(() => screen.getByRole("button", { name: "Last" }).focus());

    await user.tab();
    expect(screen.getByRole("button", { name: "First" })).toHaveFocus();
  });

  it("wraps Shift+Tab from the first control it can reach to the last, past an inert one before it", async () => {
    const user = userEvent.setup();
    render(<Dialog />);
    act(() => screen.getByRole("button", { name: "First" }).focus());

    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Last" })).toHaveFocus();
  });
});

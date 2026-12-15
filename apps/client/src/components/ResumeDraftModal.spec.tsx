import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ResumeDraftModal } from "@/components/ResumeDraftModal";

function open() {
  const onContinue = vi.fn();
  const onStartFresh = vi.fn();
  render(
    <ResumeDraftModal title="Resume your draft?" message="You have unsaved edits from 5m ago." onContinue={onContinue} onStartFresh={onStartFresh} />,
  );
  return { onContinue, onStartFresh, dialog: screen.getByRole("dialog", { name: "Resume your draft?" }) };
}

describe("ResumeDraftModal", () => {
  it("offers Continue draft as its one blue primary, focused, beside Start fresh", () => {
    open();

    const resume = screen.getByRole("button", { name: "Continue draft" });
    expect(resume).toHaveAttribute("data-variant", "ai");
    expect(resume).toHaveFocus();
    expect(screen.getByRole("button", { name: "Start fresh" })).toHaveAttribute("data-variant", "secondary");
  });

  it("leaves only by its two buttons: Escape and the backdrop do nothing", async () => {
    const user = userEvent.setup();
    const { onContinue, onStartFresh, dialog } = open();

    await user.keyboard("{Escape}");
    await user.click(dialog.parentElement!);
    expect(onContinue).not.toHaveBeenCalled();
    expect(onStartFresh).not.toHaveBeenCalled();

    act(() => screen.getByRole("button", { name: "Continue draft" }).focus());
    await user.tab();
    expect(screen.getByRole("button", { name: "Start fresh" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onStartFresh).toHaveBeenCalledTimes(1);
  });

  it("keeps Tab inside it", async () => {
    const user = userEvent.setup();
    open();

    await user.tab();
    await user.tab();
    await user.tab();
    expect(screen.getByRole("dialog", { name: "Resume your draft?" })).toContainElement(document.activeElement as HTMLElement);
  });
});

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Switch } from "@/components/ui/switch";

const shown = (props: { checked: boolean; pending?: boolean }) => {
  const onCheckedChange = vi.fn();
  render(
    <>
      <label htmlFor="s">Email me</label>
      <Switch id="s" onCheckedChange={onCheckedChange} {...props} />
    </>,
  );
  return { onCheckedChange, control: screen.getByRole("switch", { name: "Email me" }) };
};

describe("Switch", () => {
  it("says whether it is on, and asks for the other by a press, its label or the keyboard", async () => {
    const { onCheckedChange, control } = shown({ checked: true });
    expect(control).toBeChecked();
    await userEvent.click(control);
    await userEvent.click(screen.getByText("Email me"));
    await userEvent.keyboard(" ");
    expect(onCheckedChange.mock.calls).toEqual([[false], [false], [false]]);
    expect(control).toBeChecked();
  });

  it("takes no press while pending, says so, and keeps focus", async () => {
    const { onCheckedChange, control } = shown({ checked: false, pending: true });
    control.focus();
    await userEvent.click(control);
    await userEvent.keyboard("{Enter}");
    expect(onCheckedChange).not.toHaveBeenCalled();
    expect(control).toHaveFocus();
    expect(control).toHaveAttribute("aria-disabled", "true");
    expect(control).not.toBeDisabled();
    expect(control).not.toBeChecked();
  });
});

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CreateOrgModal } from "@/components/OrgSwitcher";
import { blurAsDisabled } from "@/lib/disabledBlur.testing";
import { useOrgs } from "@/store/useOrgs";

function openModal() {
  render(
    <>
      <button type="button">Behind</button>
      <CreateOrgModal open onClose={vi.fn()} />
      <button type="button">Also behind</button>
    </>,
  );
  return { field: screen.getByPlaceholderText("Organization name"), cancel: screen.getByRole("button", { name: "Cancel" }) };
}

describe("CreateOrgModal: Tab stays inside", () => {
  it("cycles between the name field and Cancel while Create waits for a name", async () => {
    const user = userEvent.setup();
    const { field, cancel } = openModal();
    expect(field).toHaveFocus();

    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(field).toHaveFocus();
    await user.tab({ shift: true });
    expect(cancel).toHaveFocus();
  });

  it("wraps from Create back to the name field once it has a name", async () => {
    const user = userEvent.setup();
    const { field } = openModal();

    await user.type(field, "Acme");
    await user.tab();
    await user.tab();
    expect(screen.getByRole("button", { name: "Create" })).toHaveFocus();
    await user.tab();
    expect(field).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Create" })).toHaveFocus();
  });

  it.each([
    ["while it creates", false],
    ["once it fails", true],
  ])("keeps Tab inside after Create holds itself off, %s", async (_case, fails) => {
    let fail!: (e: Error) => void;
    vi.spyOn(useOrgs.getState(), "createAndSwitch").mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const user = userEvent.setup();
    const { field } = openModal();

    await user.type(field, "Acme");
    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");
    const creating = screen.getByRole<HTMLButtonElement>("button", { name: "Creating..." });
    expect(creating).toBeDisabled();
    blurAsDisabled(creating);
    if (fails) {
      await act(async () => fail(new Error("Service unavailable")));
      expect(screen.getByText("Service unavailable")).toBeInTheDocument();
    }

    await user.tab();
    expect(field).toHaveFocus();
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<CreateOrgModal open onClose={onClose} />);

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CreateOrgModal } from "@/components/OrgSwitcher";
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
  ])("keeps focus on Create, busy rather than disabled, and Tab inside, %s", async (_case, fails) => {
    let fail!: (e: Error) => void;
    vi.spyOn(useOrgs.getState(), "createAndSwitch").mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const user = userEvent.setup();
    const { field } = openModal();

    await user.type(field, "Acme");
    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");
    const creating = screen.getByRole<HTMLButtonElement>("button", { name: "Creating..." });
    expect(creating).toHaveFocus();
    expect(creating).toHaveAttribute("aria-busy", "true");
    expect(creating).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
    if (fails) {
      await act(async () => fail(new Error("Service unavailable")));
      expect(screen.getByRole("alert")).toHaveTextContent("Service unavailable");
      expect(screen.getByRole("button", { name: "Create" })).toHaveFocus();
    }

    await user.tab();
    expect(field).toHaveFocus();
  });

  it.each([
    ["Escape", (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Escape}")],
    ["a click on its backdrop", (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("dialog").parentElement!)],
  ])("stays open through %s while it creates, and shows the failure it ends in", async (_case, leave) => {
    let fail!: (e: Error) => void;
    vi.spyOn(useOrgs.getState(), "createAndSwitch").mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<CreateOrgModal open onClose={onClose} />);

    await user.keyboard("Acme{Enter}");
    expect(screen.getByRole("button", { name: "Creating..." })).toBeInTheDocument();
    await leave(user);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => fail(new Error("Service unavailable")));

    expect(screen.getByRole("dialog", { name: "Create organization" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Service unavailable");
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<CreateOrgModal open onClose={onClose} />);

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

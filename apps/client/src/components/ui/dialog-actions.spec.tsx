import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DialogActions } from "@/components/ui/dialog-actions";

describe("DialogActions inside a form", () => {
  it("submits it from none of its buttons, each doing only its own job", async () => {
    const submit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const alt = vi.fn();
    const user = userEvent.setup();
    render(
      <form onSubmit={submit}>
        <DialogActions confirmLabel="Turn on" onConfirm={onConfirm} onCancel={onCancel} alt={{ label: "Start again", onClick: alt }} />
      </form>,
    );

    for (const name of ["Cancel", "Start again", "Turn on"]) await user.click(screen.getByRole("button", { name }));

    expect(submit).not.toHaveBeenCalled();
    expect([onCancel, alt, onConfirm].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
  });
});

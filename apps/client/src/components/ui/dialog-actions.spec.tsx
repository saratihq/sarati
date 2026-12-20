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

describe("DialogActions on a narrow screen", () => {
  it("wraps, keeping cancel and the primary together on the right, so the third way out takes its own line", () => {
    render(<DialogActions confirmLabel="Copy and close" cancelLabel="Go back" onConfirm={vi.fn()} onCancel={vi.fn()} alt={{ label: "Close anyway", onClick: vi.fn() }} />);
    const alt = screen.getByRole("button", { name: "Close anyway" });
    const pair = screen.getByRole("button", { name: "Go back" }).parentElement!;

    expect(screen.getByRole("button", { name: "Copy and close" }).parentElement).toBe(pair);
    expect(alt.parentElement).toBe(pair.parentElement);
    expect(pair.parentElement).toHaveClass("flex-wrap");
    expect(pair).toHaveClass("flex-wrap", "ml-auto");
    expect(alt).toHaveClass("mr-auto");
  });
});

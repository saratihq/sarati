import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InlineError } from "@/components/ui/inline-error";

describe("InlineError: its Retry", () => {
  it("retries without submitting a form it sits in", async () => {
    const submit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const retry = vi.fn();
    render(
      <form onSubmit={submit}>
        <InlineError message="Couldn't load the list" onRetry={retry} />
      </form>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(retry).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });
});

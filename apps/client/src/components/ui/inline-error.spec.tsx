import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InlineError } from "@/components/ui/inline-error";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

function Failed({ load }: { load: () => Promise<unknown> }) {
  const handBack = useRetryHandBack(false, () => null);
  return <InlineError message="Couldn't load the list" retry={{ handBack, load }} />;
}

describe("InlineError: its Retry", () => {
  it("retries without submitting a form it sits in", async () => {
    const submit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const load = vi.fn(() => Promise.resolve());
    render(
      <form onSubmit={submit}>
        <Failed load={load} />
      </form>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(load).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it("reads Retrying… with focus kept and takes no second press until its load answers, then announces the failure afresh", async () => {
    const answer = Promise.withResolvers<void>();
    const load = vi.fn(() => answer.promise);
    const user = userEvent.setup();
    render(<Failed load={load} />);
    act(() => screen.getByRole("button", { name: "Retry" }).focus());

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => answer.resolve());
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load the list");
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
  });
});

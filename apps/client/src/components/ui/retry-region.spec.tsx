import { useState } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { RetryRegion } from "@/components/ui/retry-region";
import { alertsAdded } from "@/lib/alertsAdded.testing";

const FAILED = "Couldn't load the API keys";

function Keys({ load }: { load: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(FAILED);
  const reload = async () => {
    try {
      await load();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : FAILED);
    }
  };
  return (
    <section aria-label="API keys">
      <RetryRegion error={error} onRetry={reload}>
        <p>Nightly export</p>
      </RetryRegion>
    </section>
  );
}

describe("RetryRegion", () => {
  it("puts up a new alert when a Retry fails again, the same failure too, quiet while it retries, with focus kept on Retry", async () => {
    const loading = Promise.withResolvers<void>();
    const user = userEvent.setup();
    render(<Keys load={() => loading.promise} />);
    act(() => screen.getByRole("button", { name: "Retry" }).focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.getByText(FAILED)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => loading.reject(new Error(FAILED)));
    expect(added).toEqual([FAILED]);
    expect(screen.getByRole("alert")).toHaveTextContent(FAILED);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
  });
});

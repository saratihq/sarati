import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SettingsFailedRow } from "@/components/ui/settings-row";
import { alertsAdded } from "@/lib/alertsAdded.testing";

const FAILED = "Couldn't load your password settings";
const row = (retrying: boolean) => (
  <SettingsFailedRow icon={null} label="Password" detail={FAILED} retrying={retrying} onRetry={vi.fn()} />
);

describe("SettingsFailedRow", () => {
  it("puts up a new alert each time a Retry fails, so the failure is announced again, keeping it shown while it retries", async () => {
    const { rerender } = render(row(false));
    const first = screen.getByRole("alert");
    expect(first).toHaveTextContent(FAILED);
    const added = alertsAdded();

    rerender(row(true));
    expect(screen.getByText(FAILED)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveAttribute("aria-busy", "true");

    rerender(row(false));
    await act(async () => undefined);
    expect(screen.getByRole("alert")).not.toBe(first);
    expect(added).toEqual([FAILED]);
  });
});

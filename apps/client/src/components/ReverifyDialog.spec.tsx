import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
}));

beforeEach(() => {
  writeLocalSession("token", new Date(Date.now() + 3_600_000).toISOString());
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: true,
    awaiting_bootstrap: false,
    oidc: false,
    email_delivery: false,
    password_reset: false,
  });
});

afterEach(() => {
  clearLocalSession();
});

describe("ReverifyDialog: confirming it's you in place", () => {
  it("names its button Confirm, never single sign-on, while it reads how you sign in and once it can't", async () => {
    let fail: (reason: Error) => void = () => undefined;
    vi.mocked(api.authMe).mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    render(<ReverifyDialog open why="Setting a password needs you to confirm it's you." returnTo="/settings" onConfirmed={vi.fn()} onCancel={vi.fn()} />);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("status")).toHaveTextContent("Checking how you sign in...");
    expect(within(dialog).getByRole("button", { name: "Confirm" })).toBeDisabled();

    await act(async () => fail(new Error("Can't reach the Sarati server.")));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Can't reach the Sarati server.");
    expect(within(dialog).getByRole("button", { name: "Confirm" })).toBeDisabled();
    expect(within(dialog).queryByRole("button", { name: /single sign-on/ })).not.toBeInTheDocument();
  });
});

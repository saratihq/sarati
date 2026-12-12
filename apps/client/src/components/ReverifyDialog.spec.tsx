import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
}));

/** An instance offering `offered`, and an account with or without a password connected to `connected`. */
function signsInWith(password: boolean, offered: api.SignInProvider[], connected: api.SignInProvider[]) {
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: true,
    awaiting_bootstrap: false,
    providers: offered,
    email_delivery: true,
    password_reset: true,
  });
  vi.mocked(api.authMe).mockResolvedValue({
    user: { id: "u1", email: "me@example.com", name: "Me" },
    sign_in: { password, providers: Object.fromEntries(offered.map((p) => [p, { connected: connected.includes(p), email: null }])) },
  });
}

beforeEach(() => {
  writeLocalSession("token", new Date(Date.now() + 3_600_000).toISOString());
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: true,
    awaiting_bootstrap: false,
    providers: [],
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
  it("names its button Confirm while it reads how you sign in, even where a provider would confirm it", async () => {
    signsInWith(false, ["google"], ["google"]);
    vi.mocked(api.authMe).mockReturnValueOnce(new Promise(() => undefined));
    render(<ReverifyDialog open why="Setting a password needs you to confirm it's you." returnTo="/settings" onConfirmed={vi.fn()} onCancel={vi.fn()} onReset={vi.fn()} />);
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByRole("button", { name: "Confirm" })).toBeDisabled();
    expect(within(dialog).queryByRole("button", { name: /Google|Email me a code/ })).not.toBeInTheDocument();
  });

  it("confirms a password-less account through the provider it is connected to, never offering a code while one is", async () => {
    signsInWith(false, ["google", "github"], ["github"]);
    const onReset = vi.fn();
    render(<ReverifyDialog open why="Setting a password needs you to confirm it's you." returnTo="/settings" onConfirmed={vi.fn()} onCancel={vi.fn()} onReset={onReset} />);
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByRole("button", { name: "Continue with GitHub" })).toBeEnabled();
    expect(within(dialog).queryByRole("button", { name: "Email me a code" })).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/can't confirm it's you in place/)).not.toBeInTheDocument();
  });

  it("offers a code by email only once neither a password nor a connected provider can confirm it here, and says to sign in again where it can't", async () => {
    signsInWith(false, ["google"], []);
    const onReset = vi.fn();
    const { unmount } = render(<ReverifyDialog open why="Setting a password needs you to confirm it's you." returnTo="/settings" onConfirmed={vi.fn()} onCancel={vi.fn()} onReset={onReset} />);
    await userEvent.click(await screen.findByRole("button", { name: "Email me a code" }));
    expect(onReset).toHaveBeenCalledTimes(1);
    unmount();

    render(<ReverifyDialog open why="Deleting your account needs you to confirm it's you." returnTo="/settings" onConfirmed={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText(/Sign out, sign in again, and try within 10 minutes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
  });
});

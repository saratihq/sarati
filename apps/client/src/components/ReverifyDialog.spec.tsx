import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { offeredResetEmail, offerResetEmail } from "@/lib/resetEmail";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  reverifyPassword: vi.fn(),
}));
const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));

const CANT_CONFIRM = "This sign-in can't confirm it's you in place.";

/** An instance offering `offered`, with passwords on or off and sending mail or not — a reset is emailed only with both, as the service answers — and an account with or without a password connected to `connected`, its address confirmed or not. */
function signsInWith(
  password: boolean,
  offered: api.SignInProvider[],
  connected: api.SignInProvider[],
  { passwordsOn = true, mail = passwordsOn, verified = true }: { passwordsOn?: boolean; mail?: boolean; verified?: boolean } = {},
) {
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: passwordsOn,
    awaiting_bootstrap: false,
    providers: offered,
    email_delivery: mail,
    password_reset: passwordsOn && mail,
  });
  vi.mocked(api.authMe).mockResolvedValue({
    user: { id: "u1", email: "me@example.com", name: "Me" },
    email_verified: verified,
    sign_in: { password, providers: Object.fromEntries(offered.map((p) => [p, { connected: connected.includes(p), email: null }])) },
  });
}

const deleting = (returnTo = "/settings") => (
  <ReverifyDialog open why="Deleting your account needs you to confirm it's you." returnTo={returnTo} onConfirmed={vi.fn()} onCancel={vi.fn()} />
);

beforeEach(() => {
  push.mockClear();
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
  offerResetEmail("");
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
    render(<ReverifyDialog open why="Setting a password needs you to confirm it's you." returnTo="/settings" onConfirmed={vi.fn()} onCancel={vi.fn()} />);
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByRole("button", { name: "Confirm" })).toBeDisabled();
    expect(within(dialog).queryByRole("button", { name: /Google|Email me a code/ })).not.toBeInTheDocument();
  });

  it("confirms a password-less account through the provider it is connected to, never offering a code while one is", async () => {
    signsInWith(false, ["google", "github"], ["github"]);
    render(<ReverifyDialog open why="Setting a password needs you to confirm it's you." returnTo="/settings" onConfirmed={vi.fn()} onCancel={vi.fn()} />);
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByRole("button", { name: "Continue with GitHub" })).toBeEnabled();
    expect(within(dialog).queryByRole("button", { name: "Email me a code" })).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/can't confirm it's you in place/)).not.toBeInTheDocument();
  });

  it("offers a Sarati sign-in neither a password nor a provider confirms a code by email, from any dialog, coming back where it was asked, never telling it to sign out", async () => {
    signsInWith(false, ["github"], []);
    render(deleting("/settings?delete=1"));
    const dialog = screen.getByRole("dialog");
    const button = await within(dialog).findByRole("button", { name: "Email me a code" });
    expect(dialog).toHaveTextContent(`${CANT_CONFIRM} We can email you a code to set your password instead.`);
    expect(dialog).not.toHaveTextContent(/sign out|sign in again/i);

    await userEvent.click(button);
    expect(offeredResetEmail()).toBe("me@example.com");
    expect(push).toHaveBeenCalledWith("/forgot-password?redirect_url=%2Fsettings%3Fdelete%3D1");
  });

  it("never offers a code to an address the account never confirmed, which no reset is sent to, asking an owner instead", async () => {
    signsInWith(false, ["github"], [], { verified: false });
    render(deleting());
    const dialog = screen.getByRole("dialog");
    expect(
      await within(dialog).findByText(`${CANT_CONFIRM} Ask an owner of this Sarati to set a password for you with sarati-set-password.`),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Email me a code" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirm" })).toBeDisabled();
    expect(offeredResetEmail()).toBe("");
  });

  it("asks an owner for what a Sarati sign-in neither confirms lacks where no reset can be emailed, mail or not, never telling it to sign out", async () => {
    for (const [password, passwordsOn, mail, ask] of [
      [false, true, false, "set a password for you with sarati-set-password"],
      [true, false, false, "turn on password sign-in"],
      [false, false, false, "turn on password sign-in and set a password for you with sarati-set-password"],
      [true, false, true, "turn on password sign-in"],
      [false, false, true, "turn on password sign-in and set a password for you with sarati-set-password"],
    ] as const) {
      signsInWith(password, ["github"], [], { passwordsOn, mail });
      const { unmount } = render(deleting());
      const dialog = screen.getByRole("dialog");
      expect(await within(dialog).findByText(`${CANT_CONFIRM} Ask an owner of this Sarati to ${ask}.`)).toBeInTheDocument();
      expect(dialog).not.toHaveTextContent(/sign out|sign in again/i);
      expect(within(dialog).queryByLabelText("Password")).not.toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: "Email me a code" })).not.toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Confirm" })).toBeDisabled();
      unmount();
    }
  });

  it("says a refused password might be the pause, which refuses the right one too", async () => {
    signsInWith(true, [], []);
    vi.mocked(api.reverifyPassword).mockRejectedValueOnce(
      new api.ApiError("That password does not match this account, or password sign-in is paused after too many tries.", 401, "invalid_credentials", {
        code: "invalid_credentials",
      }),
    );
    render(deleting());
    const dialog = screen.getByRole("dialog");
    await userEvent.type(await within(dialog).findByLabelText("Password"), "the-right-passphrase{Enter}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "That isn't your password, or password checks are paused for an hour after too many wrong tries.",
    );
  });
});

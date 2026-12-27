import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import * as providerFlow from "@/lib/providerFlow";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { offeredResetEmail, offerResetEmail } from "@/lib/resetEmail";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  reverifyPassword: vi.fn(),
  reverifySecondFactor: vi.fn(),
}));
vi.mock("@/lib/providerFlow", async (importOriginal) => ({
  ...(await importOriginal<typeof providerFlow>()),
  beginProviderFlow: vi.fn(),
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
    email_vouched: false,
    sign_in: { password, providers: Object.fromEntries(offered.map((p) => [p, { connected: connected.includes(p), email: null }])), two_step: { on: false, backup_codes_left: 0 } },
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
  it("holds its Retry, reading Retrying…, while it checks again, keeps focus there when that fails, and hands it to the dialog once it can say how", async () => {
    signsInWith(false, ["github"], ["github"]);
    const authMe = vi.mocked(api.authMe);
    authMe.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const user = userEvent.setup();
    render(<ReverifyDialog open why="Setting a password needs you to confirm it's you." returnTo="/settings" onConfirmed={vi.fn()} onCancel={vi.fn()} />);
    const dialog = screen.getByRole("dialog");

    const failing = Promise.withResolvers<Awaited<ReturnType<typeof api.authMe>>>();
    authMe.mockReturnValueOnce(failing.promise);
    (await within(dialog).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(within(dialog).getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(authMe).toHaveBeenCalledTimes(2);

    await act(async () => failing.reject(new Error("Still can't reach the Sarati server.")));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Still can't reach the Sarati server.");
    expect(within(dialog).getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    const viaGitHub = await within(dialog).findByRole("button", { name: "Continue with GitHub" });
    expect(dialog).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(push).not.toHaveBeenCalled();
    await user.tab();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    expect(viaGitHub).toBeEnabled();
    expect(dialog).toHaveAttribute("tabindex", "-1");
  });

  it("puts up a new alert when a Retry fails again, the same failure too, quiet while it checks, with focus kept on Retry", async () => {
    const authMe = vi.mocked(api.authMe);
    authMe.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const user = userEvent.setup();
    render(deleting());
    const dialog = screen.getByRole("dialog");
    (await within(dialog).findByRole("button", { name: "Retry" })).focus();
    const added = alertsAdded();

    const failing = Promise.withResolvers<Awaited<ReturnType<typeof api.authMe>>>();
    authMe.mockReturnValueOnce(failing.promise);
    await user.keyboard("{Enter}");
    expect(within(dialog).getByText("Can't reach the Sarati server.")).toBeInTheDocument();
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => failing.reject(new Error("Can't reach the Sarati server.")));
    expect(added).toEqual(["Can't reach the Sarati server."]);
    expect(within(dialog).getByRole("button", { name: "Retry" })).toHaveFocus();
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

  const wrong = () => new api.ApiError("no", 401, "invalid_credentials", { code: "invalid_credentials" });
  const paused = () => new api.ApiError("no", 429, "confirm_paused", { code: "confirm_paused", retry_after_s: 2400 });

  it("tells a wrong password from the pause, which names how long it lasts", async () => {
    signsInWith(true, [], []);
    vi.mocked(api.reverifyPassword).mockRejectedValueOnce(wrong()).mockRejectedValueOnce(paused());
    render(deleting());
    const dialog = screen.getByRole("dialog");
    await userEvent.type(await within(dialog).findByLabelText("Password"), "not-my-password{Enter}");
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toBe("That isn't your password."));
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toBe(
        "Too many wrong tries, so this device can't confirm it's you for 40 minutes. Your other devices still can.",
      ),
    );

    vi.mocked(api.reverifyPassword).mockRejectedValueOnce(new api.ApiError("ThrottlerException: Too Many Requests", 429, undefined, {}, 42));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toBe("Try again in 42 seconds."));
  });

  it("offers a forgotten password a reset by email beside it, coming back where it was asked, but not while the password is checked", async () => {
    signsInWith(true, [], []);
    const checking = Promise.withResolvers<void>();
    vi.mocked(api.reverifyPassword).mockReturnValueOnce(checking.promise);
    render(deleting("/settings?delete=1"));
    const dialog = screen.getByRole("dialog");
    const forgot = await within(dialog).findByRole("link", { name: "Forgot password?" });
    expect(forgot).toHaveAttribute("href", "/forgot-password?redirect_url=%2Fsettings%3Fdelete%3D1");

    await userEvent.type(within(dialog).getByLabelText("Password"), "not-my-password{Enter}");
    expect(fireEvent.click(forgot)).toBe(false);
    expect(offeredResetEmail()).toBe("");
    await act(async () => checking.reject(paused()));
    expect(dialog).not.toHaveTextContent("Ask an owner");

    fireEvent.click(forgot);
    expect(offeredResetEmail()).toBe("me@example.com");
  });

  it("names an owner's help once a password is refused only where no reset can be emailed and no provider confirms it", async () => {
    const HELP = "Forgotten it? Ask an owner of this Sarati to set a password for you with sarati-set-password.";
    for (const [mail, verified, connected, helps] of [
      [false, true, [], true],
      [true, false, [], true],
      [false, true, ["github"], false],
      [true, true, [], false],
    ] as [boolean, boolean, api.SignInProvider[], boolean][]) {
      signsInWith(true, ["github"], connected, { mail, verified });
      vi.mocked(api.reverifyPassword).mockRejectedValueOnce(paused());
      const { unmount } = render(deleting());
      const dialog = screen.getByRole("dialog");
      const box = await within(dialog).findByLabelText("Password");
      expect(within(dialog).queryByRole("link", { name: "Forgot password?" }) !== null).toBe(mail && verified);
      expect(dialog).not.toHaveTextContent("Ask an owner");
      await userEvent.type(box, "not-my-password{Enter}");
      await within(dialog).findByRole("alert");
      expect(within(dialog).queryByText(HELP) !== null).toBe(helps);
      unmount();
    }
  });

  it("keeps focus on Confirm while it checks the password, and there once the password is refused", async () => {
    signsInWith(true, [], []);
    const checking = Promise.withResolvers<void>();
    vi.mocked(api.reverifyPassword).mockReturnValueOnce(checking.promise);
    const user = userEvent.setup();
    render(deleting());
    const dialog = screen.getByRole("dialog");
    await user.type(await within(dialog).findByLabelText("Password"), "not-my-password");

    act(() => within(dialog).getByRole("button", { name: "Confirm" }).focus());
    await user.keyboard("{Enter}");
    const confirming = within(dialog).getByRole("button", { name: "Confirming..." });
    expect(confirming).toHaveFocus();
    expect(confirming).toHaveAttribute("aria-busy", "true");
    await user.keyboard("{Enter}");
    expect(api.reverifyPassword).toHaveBeenCalledTimes(1);

    await act(async () => checking.reject(new api.ApiError("no", 401, "invalid_credentials", { code: "invalid_credentials" })));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("That isn't your password");
    expect(within(dialog).getByRole("button", { name: "Confirm" })).toHaveFocus();
  });
});

it("ReverifyDialog says why a password's answer was not waited for", async () => {
  signsInWith(true, [], []);
  vi.mocked(api.reverifyPassword).mockRejectedValueOnce(new api.LeftMeanwhile("This browser signed out before Sarati answered", "Sign in to check."));
  render(deleting());
  await userEvent.type(await screen.findByLabelText("Password"), "a-passphrase{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This browser signed out before Sarati answered. This may have gone through. Sign in to check.",
  );
});

describe("ReverifyDialog: an account with two-step verification on", () => {
  const reverifyCode = vi.mocked(api.reverifySecondFactor);
  const enrolled = (password = true) => {
    signsInWith(password, ["google"], ["google"]);
    vi.mocked(api.authMe).mockResolvedValue({
      user: { id: "u1", email: "me@example.com", name: "Me" },
      email_verified: true,
      email_vouched: false,
      sign_in: { password, providers: { google: { connected: true, email: null } }, two_step: { on: true, backup_codes_left: 8 } },
    });
  };
  const refusal = (code: string, status: number, details: Record<string, unknown> = {}) =>
    new api.ApiError(code, status, code, { code, ...details });

  function open() {
    const onConfirmed = vi.fn();
    const onCancel = vi.fn();
    render(
      <ReverifyDialog open why="Deleting your account needs you to confirm it's you." returnTo="/settings" onConfirmed={onConfirmed} onCancel={onCancel} />,
    );
    return { onConfirmed, onCancel };
  }

  beforeEach(() => {
    reverifyCode.mockReset();
  });

  it("says why its answer was not waited for when this browser signed in to another account, never that Sarati can't be reached", async () => {
    enrolled();
    reverifyCode.mockRejectedValue(new api.LeftMeanwhile("This browser signed in to another account before Sarati answered", "Reload the page."));
    const { onConfirmed } = open();
    await userEvent.click(await screen.findByLabelText("Authenticator code"));
    await userEvent.keyboard("654321");
    const said = await screen.findByRole("alert");
    expect(said).toHaveTextContent("This browser signed in to another account before Sarati answered");
    expect(said).toHaveTextContent("This may have gone through. Reload the page.");
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it("asks only for a code, never the password or a provider, and confirms as its last digit lands", async () => {
    enrolled();
    reverifyCode.mockResolvedValue(undefined);
    const { onConfirmed } = open();
    const dialog = screen.getByRole("dialog");
    const box = await within(dialog).findByLabelText("Authenticator code");

    expect(box).toHaveFocus();
    expect(within(dialog).queryByLabelText("Password")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Google/ })).toBeNull();
    expect(dialog).toHaveTextContent("so enter a code from your authenticator app or a backup code.");
    expect(within(dialog).getByRole("button", { name: "Confirm" })).toBeDisabled();
    await userEvent.keyboard("123456");

    expect(reverifyCode).toHaveBeenCalledWith({ totp: "123456" });
    await waitFor(() => expect(onConfirmed).toHaveBeenCalled());
  });

  it("takes a backup code instead, on Confirm", async () => {
    enrolled();
    reverifyCode.mockResolvedValue(undefined);
    const { onConfirmed } = open();
    await userEvent.click(await screen.findByRole("button", { name: "Use a backup code instead" }));
    await userEvent.keyboard("abcd-efgh-ijkl-mnop");
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));

    expect(reverifyCode).toHaveBeenCalledWith({ backup_code: "ABCDEFGHIJKLMNOP" });
    await waitFor(() => expect(onConfirmed).toHaveBeenCalled());
  });

  it("keeps focus on Confirm while it checks a backup code, and moves it to the cleared box once the code is refused", async () => {
    enrolled();
    const checking = Promise.withResolvers<void>();
    reverifyCode.mockReturnValueOnce(checking.promise);
    const user = userEvent.setup();
    open();
    await user.click(await screen.findByRole("button", { name: "Use a backup code instead" }));
    await user.keyboard("abcd-efgh-ijkl-mnop");

    act(() => screen.getByRole("button", { name: "Confirm" }).focus());
    await user.keyboard("{Enter}");
    const confirming = screen.getByRole("button", { name: "Confirming..." });
    expect(confirming).toHaveFocus();
    expect(confirming).toHaveAttribute("aria-busy", "true");

    await act(async () => checking.reject(refusal("code_invalid", 400, { attempts_left: 2 })));
    expect(screen.getByLabelText("Backup code")).toHaveFocus();
    expect(screen.getByLabelText("Backup code")).toHaveValue("");
  });

  it("says a wrong code is wrong, and that the last try was the last for now, clearing the box each time", async () => {
    enrolled();
    reverifyCode.mockRejectedValueOnce(refusal("code_invalid", 400, { attempts_left: 1 }));
    reverifyCode.mockRejectedValueOnce(refusal("code_invalid", 400, { attempts_left: 0 }));
    open();
    const box = await screen.findByLabelText("Authenticator code");
    await userEvent.keyboard("111111");
    expect(await screen.findByRole("alert")).toHaveTextContent("That code isn't right1 try left.");
    expect(box).toHaveValue("");
    expect(box).toHaveFocus();

    await userEvent.keyboard("222222");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("That was the last try for now."));
  });

  it("names how long confirming is paused after too many wrong codes, offering no password reset, which wouldn't end it", async () => {
    enrolled();
    reverifyCode.mockRejectedValueOnce(refusal("confirm_paused", 429, { retry_after_s: 3600 }));
    open();
    await screen.findByLabelText("Authenticator code");
    await userEvent.keyboard("111111");
    expect(await screen.findByRole("alert")).toHaveTextContent("this device can't confirm it's you for 60 minutes.");
    expect(screen.queryByRole("link", { name: "Forgot password?" })).not.toBeInTheDocument();
  });

  it("moves to a backup code when the authenticator can't be checked here", async () => {
    enrolled();
    reverifyCode.mockRejectedValue(refusal("authenticator_unreadable", 409));
    open();
    await screen.findByLabelText("Authenticator code");
    await userEvent.keyboard("333333");
    expect(await screen.findByRole("alert")).toHaveTextContent("Your authenticator can't be checked here");
    expect(screen.getByLabelText("Backup code")).toHaveFocus();
  });

  it("can't be cancelled while a code is being checked, so what it guards runs only as asked", async () => {
    enrolled();
    const checking = Promise.withResolvers<void>();
    reverifyCode.mockReturnValue(checking.promise);
    const { onConfirmed, onCancel } = open();
    await screen.findByLabelText("Authenticator code");
    await userEvent.keyboard("123456");
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Confirming..." })).toHaveAttribute("aria-busy", "true");

    await userEvent.keyboard("{Escape}");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => checking.resolve());
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });

  it("can't be cancelled while a password is being checked, and can be once it was refused", async () => {
    signsInWith(true, [], []);
    const checking = Promise.withResolvers<void>();
    vi.mocked(api.reverifyPassword).mockReturnValue(checking.promise);
    const { onConfirmed, onCancel } = open();
    await userEvent.type(await screen.findByLabelText("Password"), "my-password{Enter}");
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Confirming..." })).toHaveAttribute("aria-busy", "true");

    await userEvent.keyboard("{Escape}");
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => checking.reject(refusal("invalid_credentials", 401)));
    expect(onConfirmed).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("can be cancelled once a password it sent finds two-step on and can't read how to confirm", async () => {
    signsInWith(true, [], []);
    vi.mocked(api.reverifyPassword).mockRejectedValue(refusal("reverify_with_second_factor", 409));
    const { onCancel } = open();
    await userEvent.type(await screen.findByLabelText("Password"), "my-password");
    vi.mocked(api.authMe).mockRejectedValue(new Error("Couldn't check how you sign in"));
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));

    expect(await screen.findByText("Couldn't check how you sign in")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("asks for a code once two-step turned on while it asked for the password", async () => {
    signsInWith(true, [], []);
    vi.mocked(api.reverifyPassword).mockRejectedValue(refusal("reverify_with_second_factor", 409));
    open();
    await userEvent.type(await screen.findByLabelText("Password"), "my-password");
    enrolled();
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));

    expect(await screen.findByLabelText("Authenticator code")).toHaveFocus();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });
});

describe("ReverifyDialog: begun outside Settings", () => {
  it("gives the provider round trip its way back, from the dialog's own action and from another way listed", async () => {
    const begin = vi.mocked(providerFlow.beginProviderFlow);
    begin.mockReturnValue(new Promise(() => undefined));
    signsInWith(false, ["github", "google"], ["github", "google"]);
    const back = { to: "/?connect-agent-back=1", label: "Back to Connect your AI assistant" };
    const user = userEvent.setup();
    render(<ReverifyDialog open why="A new key needs you to confirm it's you." returnTo="/?connect-agent=1" back={back} onConfirmed={vi.fn()} onCancel={vi.fn()} />);
    const dialog = screen.getByRole("dialog");

    await user.click(await within(dialog).findByRole("button", { name: "Continue with Google" }));
    expect(begin).toHaveBeenLastCalledWith("google", { purpose: "reverify", returnTo: "/?connect-agent=1", back });
    cleanup();
    begin.mockClear();

    render(<ReverifyDialog open why="A new key needs you to confirm it's you." returnTo="/?connect-agent=1" back={back} onConfirmed={vi.fn()} onCancel={vi.fn()} />);
    await user.click(await within(screen.getByRole("dialog")).findByRole("button", { name: "Continue with GitHub" }));
    expect(begin).toHaveBeenLastCalledWith("github", { purpose: "reverify", returnTo: "/?connect-agent=1", back });
  });
});

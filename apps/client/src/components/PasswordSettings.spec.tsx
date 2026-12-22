import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import PasswordSettings from "@/components/PasswordSettings";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { offeredResetEmail } from "@/lib/resetEmail";
import { toast } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  changePassword: vi.fn(),
  reverifySecondFactor: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));

const changePassword = vi.mocked(api.changePassword);
const NEW = "a-new-passphrase-nobody-guessed";

function account({
  password,
  passwordsOn = true,
  resettable = passwordsOn,
  connected = false,
  verified = true,
  twoStep = false,
  vouched = false,
}: {
  password: boolean;
  passwordsOn?: boolean;
  resettable?: boolean;
  connected?: boolean;
  verified?: boolean;
  twoStep?: boolean;
  vouched?: boolean;
}) {
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: passwordsOn,
    awaiting_bootstrap: false,
    providers: ["oidc"],
    email_delivery: resettable,
    password_reset: resettable,
  });
  vi.mocked(api.authMe).mockResolvedValue({
    user: { id: "u1", email: "me@example.com", name: "Me" },
    email_verified: verified,
    email_vouched: vouched,
    sign_in: { password, providers: { oidc: { connected, email: null } }, two_step: { on: twoStep, backup_codes_left: twoStep ? 10 : 0 } },
  });
}

let user: ReturnType<typeof userEvent.setup>;

beforeEach(() => {
  user = userEvent.setup();
  writeLocalSession("token", new Date(Date.now() + 3_600_000).toISOString());
  changePassword.mockReset();
});

afterEach(() => {
  clearLocalSession();
});

describe("PasswordSettings: Settings → Security → Password", () => {
  it("changes the password with the current one, says every other device was signed out, and gives focus back", async () => {
    account({ password: true });
    changePassword.mockResolvedValue(undefined);
    const onChanged = vi.fn();
    render(<PasswordSettings onChanged={onChanged} />);
    expect(screen.getByRole("status", { name: "Loading your password" })).toBeInTheDocument();

    const open = await screen.findByRole("button", { name: "Change password" });
    await user.click(open);
    expect(screen.getByLabelText("Current password")).toHaveFocus();
    expect(screen.getByLabelText("Current password")).toHaveAttribute("autocomplete", "current-password");
    expect(screen.getByLabelText("New password")).toHaveAttribute("autocomplete", "new-password");
    expect(screen.getByText("Every other device signed in to your account will be signed out. This one stays signed in.")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Current password"), "the-old-passphrase");
    await user.type(screen.getByLabelText("New password"), NEW);
    await user.keyboard("{Enter}");

    expect(changePassword).toHaveBeenCalledWith({ current_password: "the-old-passphrase", new_password: NEW });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(toast.success).toHaveBeenCalledWith("Password changed", "Every other device signed in to your account was signed out.");
    await waitFor(() => expect(screen.getByRole("button", { name: "Change password" })).toHaveFocus());
    expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
  });

  it("marks a wrong current password on its field, and a refused new one on the new password's", async () => {
    account({ password: true });
    render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Change password" }));
    await user.type(screen.getByLabelText("Current password"), "not-it");
    await user.type(screen.getByLabelText("New password"), NEW);

    changePassword.mockRejectedValueOnce(
      new api.ApiError("wrong", 400, "current_password_invalid", { code: "current_password_invalid" }),
    );
    await user.click(screen.getByRole("button", { name: "Change password" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't confirm your password");
    expect(alert).toHaveTextContent(
      "That isn't your current password, or password checks are paused for an hour after too many wrong tries.",
    );
    expect(screen.getByLabelText("Current password")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Current password").getAttribute("aria-describedby")).toContain(alert.id);
    await waitFor(() => expect(screen.getByLabelText("Current password")).toHaveFocus());
    expect(screen.getByText("Long enough.")).toBeInTheDocument();

    changePassword.mockRejectedValueOnce(new api.ApiError("breached", 400, "password_breached", { code: "password_breached" }));
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Choose a different password");
    expect(screen.getByLabelText("New password")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Current password")).not.toHaveAttribute("aria-invalid");
    await waitFor(() => expect(screen.getByLabelText("New password")).toHaveFocus());
    expect(screen.queryByText("Long enough.")).not.toBeInTheDocument();

    changePassword.mockRejectedValueOnce(new api.ApiError("Service Unavailable", 503));
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Service Unavailable");
    expect(screen.getByLabelText("New password")).not.toHaveAttribute("aria-invalid");
    expect(screen.getByLabelText("Current password")).not.toHaveAttribute("aria-invalid");
  });

  it("asks for the current password once the account turns out to have one, showing its field with focus", async () => {
    account({ password: false });
    render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Set a password" }));
    await user.type(screen.getByLabelText("New password"), NEW);

    account({ password: true });
    changePassword.mockRejectedValueOnce(
      new api.ApiError("required", 400, "current_password_required", { code: "current_password_required" }),
    );
    await user.click(screen.getByRole("button", { name: "Set password" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Enter your current password");
    expect(alert).toHaveTextContent("This account has a password, so changing it takes the current one.");
    await waitFor(() => expect(screen.getByLabelText("Current password")).toHaveFocus());
    expect(screen.getByLabelText("Current password")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("New password")).toHaveValue(NEW);
    await user.type(screen.getByLabelText("Current password"), "the-old-passphrase");
    changePassword.mockResolvedValueOnce(undefined);
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(changePassword).toHaveBeenLastCalledWith({ current_password: "the-old-passphrase", new_password: NEW });
  });

  it("offers a code by email where this sign-in can't confirm it's you in place, carrying the account's address", async () => {
    for (const resettable of [true, false]) {
      account({ password: false, resettable });
      vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
        enabled: true,
        awaiting_bootstrap: false,
        providers: [],
        email_delivery: resettable,
        password_reset: resettable,
      });
      changePassword.mockRejectedValueOnce(new api.ApiError("stale", 403, "reauth_required", { code: "reauth_required" }));
      const { unmount } = render(<PasswordSettings />);
      await user.click(await screen.findByRole("button", { name: "Set a password" }));
      await user.type(screen.getByLabelText("New password"), NEW);
      await user.click(screen.getByRole("button", { name: "Set password" }));

      const dialog = await screen.findByRole("dialog");
      await waitFor(() => expect(dialog).toHaveTextContent("This sign-in can't confirm it's you in place."));
      expect(screen.queryByRole("button", { name: "Continue with single sign-on" })).not.toBeInTheDocument();
      expect(dialog).not.toHaveTextContent(/sign out|sign in again/i);
      if (resettable) {
        expect(dialog).toHaveTextContent("We can email you a code to set your password instead");
        await user.click(screen.getByRole("button", { name: "Email me a code" }));
        expect(offeredResetEmail()).toBe("me@example.com");
        expect(push).toHaveBeenCalledWith("/forgot-password?redirect_url=%2Fsettings%2Fsecurity");
      } else {
        expect(screen.queryByRole("button", { name: "Email me a code" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
        expect(dialog).toHaveTextContent("Ask an owner of this Sarati to set a password for you with sarati-set-password.");
      }
      unmount();
    }
  });

  it("adds a first password with no current one, asking to confirm it's you when the sign-in is not recent", async () => {
    account({ password: false });
    changePassword.mockRejectedValueOnce(new api.ApiError("stale", 403, "reauth_required", { code: "reauth_required" }));
    render(<PasswordSettings />);
    expect(await screen.findByText("Not set — add one to also sign in with your email")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Set a password" }));
    expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
    expect(screen.getByLabelText("New password")).toHaveFocus();

    await user.type(screen.getByLabelText("New password"), NEW);
    await user.click(screen.getByRole("button", { name: "Set password" }));

    expect(changePassword).toHaveBeenCalledWith({ new_password: NEW });
    expect(await screen.findByRole("dialog")).toHaveTextContent("Setting a password needs you to confirm it's you.");
  });

  it("keeps focus on Set password while it saves, and gives it back there when Confirm it's you is cancelled", async () => {
    account({ password: false });
    const saving = Promise.withResolvers<void>();
    changePassword.mockReturnValueOnce(saving.promise);
    render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Set a password" }));
    await user.type(screen.getByLabelText("New password"), NEW);

    const submit = screen.getByRole("button", { name: "Set password" });
    submit.focus();
    await user.keyboard("{Enter}");
    const pending = screen.getByRole("button", { name: "Saving..." });
    expect(pending).toHaveAttribute("aria-disabled", "true");
    expect(pending).toHaveAttribute("aria-busy", "true");
    expect(pending).toHaveFocus();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).not.toHaveAttribute("aria-busy");
    await user.keyboard("{Enter}");
    expect(changePassword).toHaveBeenCalledTimes(1);

    await act(async () => saving.reject(new api.ApiError("stale", 403, "reauth_required", { code: "reauth_required" })));
    await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set password" })).toHaveFocus();
  });

  it("changes the password of a two-step account once a code from the app confirms it's you, keeping what was typed", async () => {
    account({ password: true, twoStep: true });
    changePassword.mockRejectedValueOnce(new api.ApiError("stale", 403, "reauth_required", { code: "reauth_required" })).mockResolvedValueOnce(undefined);
    vi.mocked(api.reverifySecondFactor).mockResolvedValue(undefined);
    render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Change password" }));
    await user.type(screen.getByLabelText("Current password"), "the-old-passphrase");
    await user.type(screen.getByLabelText("New password"), NEW);
    await user.click(screen.getByRole("button", { name: "Change password" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Changing your password needs you to confirm it's you.");
    const code = await screen.findByLabelText("Authenticator code");
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    await user.type(code, "123456");

    expect(api.reverifySecondFactor).toHaveBeenCalledWith({ totp: "123456" });
    await waitFor(() => expect(changePassword).toHaveBeenCalledTimes(2));
    expect(changePassword).toHaveBeenLastCalledWith({ current_password: "the-old-passphrase", new_password: NEW });
    expect(toast.success).toHaveBeenCalledWith("Password changed", "Every other device signed in to your account was signed out.");
  });

  it("holds the button until the new password is long enough, and no longer than the service takes", async () => {
    account({ password: false });
    render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Set a password" }));
    await user.type(screen.getByLabelText("New password"), "short");
    expect(screen.getByRole("button", { name: "Set password" })).toBeDisabled();
    expect(screen.getByText("Password needs 7 more characters")).toBeInTheDocument();

    await user.clear(screen.getByLabelText("New password"));
    await user.click(screen.getByLabelText("New password"));
    await user.paste("x".repeat(api.MAX_PASSWORD_LENGTH + 1));
    expect(screen.getByRole("button", { name: "Set password" })).toBeDisabled();
    expect(screen.getByText("Password is 1 character too long")).toBeInTheDocument();
  });

  it("is not there where passwords are off, or for a sign-in this instance did not issue", async () => {
    account({ password: true, passwordsOn: false });
    const { container, unmount } = render(<PasswordSettings />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    unmount();

    clearLocalSession();
    account({ password: true });
    const again = render(<PasswordSettings />);
    await waitFor(() => expect(again.container).toBeEmptyDOMElement());
  });

  it("says in its own row that it couldn't load, and tries again", async () => {
    account({ password: true });
    vi.mocked(api.getLocalAuthStatus).mockRejectedValueOnce(new api.ApiError("Service Unavailable", 503));
    render(<PasswordSettings />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load your password settings");
    expect(screen.getByText("Password")).toBeInTheDocument();
    expect(screen.queryByText("Service Unavailable")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Change password" })).toBeInTheDocument();
  });

  it("holds its Retry, reading Retrying…, while it loads again, keeps focus there when that fails, and hands it to the row once it loads", async () => {
    account({ password: true });
    const status = vi.mocked(api.getLocalAuthStatus);
    status.mockRejectedValueOnce(new api.ApiError("Service Unavailable", 503));
    render(<PasswordSettings />);

    const failing = Promise.withResolvers<Awaited<ReturnType<typeof api.getLocalAuthStatus>>>();
    status.mockReturnValueOnce(failing.promise);
    const failed = await screen.findByRole("alert");
    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.getByText("Couldn't load your password settings")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading your password" })).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(status).toHaveBeenCalledTimes(2);

    await act(async () => failing.reject(new api.ApiError("Service Unavailable", 503)));
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load your password settings");
    expect(screen.getByRole("alert")).not.toBe(failed);

    await user.keyboard("{Enter}");
    const open = await screen.findByRole("button", { name: "Change password" });
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(open);
    await user.keyboard("{Enter}");
    expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
    await user.tab();
    expect(open).toHaveFocus();
  });

  it("offers no password to an account that signs in through the identity provider, and says why", async () => {
    account({ password: false, connected: true });
    render(<PasswordSettings />);
    expect(
      await screen.findByText("You sign in through your organization's identity provider, so there's no password to set here"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("offers a reset beside the current password, coming back to Settings, only where one can be emailed to a confirmed address", async () => {
    account({ password: true });
    const { unmount } = render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Change password" }));
    const forgot = screen.getByRole("link", { name: "Forgot password?" });
    expect(forgot).toHaveAttribute("href", "/forgot-password?redirect_url=%2Fsettings%2Fsecurity");
    forgot.addEventListener("click", (e) => e.preventDefault());
    await user.click(forgot);
    expect(offeredResetEmail()).toBe("me@example.com");
    unmount();

    account({ password: true, resettable: false });
    const { unmount: unmountOff } = render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Change password" }));
    expect(screen.queryByRole("link", { name: "Forgot password?" })).not.toBeInTheDocument();
    unmountOff();

    account({ password: true, verified: false });
    render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Change password" }));
    expect(screen.getByLabelText("Current password")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Forgot password?" })).not.toBeInTheDocument();
    expect(screen.queryByText(/confirm your email first/)).not.toBeInTheDocument();
  });

  it("asks a vouched account to confirm its email before a reset by email", async () => {
    account({ password: true, verified: false, vouched: true });
    const { unmount } = render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Change password" }));
    expect(screen.queryByRole("link", { name: "Forgot password?" })).not.toBeInTheDocument();
    expect(screen.getByText(/To reset your password by email, confirm your email first in/)).toHaveTextContent(
      "To reset your password by email, confirm your email first in Profile.",
    );
    expect(screen.getByRole("link", { name: "Profile" })).toHaveAttribute("href", "/settings?confirm_email=1");
    unmount();

    account({ password: true, verified: false, vouched: true, resettable: false });
    render(<PasswordSettings />);
    await user.click(await screen.findByRole("button", { name: "Change password" }));
    expect(screen.queryByText(/confirm your email first/)).not.toBeInTheDocument();
  });
});

it("says a password change may have gone through when this browser signed out before the answer, never that Sarati can't be reached", async () => {
  account({ password: true });
  changePassword.mockRejectedValueOnce(new api.LeftMeanwhile("This browser signed out before Sarati answered", "Sign in to check."));
  render(<PasswordSettings />);
  await user.click(await screen.findByRole("button", { name: "Change password" }));
  await user.type(screen.getByLabelText("Current password"), "the-old-passphrase");
  await user.type(screen.getByLabelText("New password"), NEW);
  await user.click(screen.getByRole("button", { name: "Change password" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This browser signed out before Sarati answeredThis may have gone through. Sign in to check.",
  );
});

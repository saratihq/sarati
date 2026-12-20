import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as session from "@/api/session";
import { fakeTurnstile } from "@/components/BotCheck.fake";
import { PasswordReset } from "@/components/PasswordReset";
import { offerResetEmail, offeredResetEmail } from "@/lib/resetEmail";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  requestPasswordReset: vi.fn(),
  resendPasswordReset: vi.fn(),
  completePasswordReset: vi.fn(),
  completeSecondFactor: vi.fn(),
  getEmailPause: vi.fn(),
}));
vi.mock("@/api/session", async (importOriginal) => ({
  ...(await importOriginal<typeof session>()),
  resumeSession: vi.fn(),
}));

const requestReset = vi.mocked(api.requestPasswordReset);
const resendReset = vi.mocked(api.resendPasswordReset);
const completeReset = vi.mocked(api.completePasswordReset);
const emailPause = vi.mocked(api.getEmailPause);

const GRANT = { token: "t", session_expires_at: "" } as unknown as api.LocalSessionGrant;
const PENDING: api.PendingSignUp = { challenge_id: "ch-1", resend_after: 30, expires_in: 600, resends_left: 2 };
const PASSWORD = "a-long-enough-passphrase";
const primaries = () => document.querySelectorAll('[data-slot="button"][data-variant="ai"]');
const codeBox = () => screen.getByLabelText("Verification code");
const newPassword = () => screen.getByLabelText("New password");

let user: ReturnType<typeof userEvent.setup>;

function renderReset() {
  const onSignedIn = vi.fn();
  render(<PasswordReset signInHref="/login" onSignedIn={onSignedIn} />);
  return { onSignedIn };
}

async function reachCodeStep() {
  await user.type(screen.getByLabelText("Email"), "pat@example.com");
  await user.click(screen.getByRole("button", { name: "Send code" }));
  return screen.findByRole("heading", { name: "Check your email" });
}

async function enter(code: string, password = PASSWORD) {
  await user.click(codeBox());
  await user.keyboard(code);
  await user.type(newPassword(), password);
  await user.click(screen.getByRole("button", { name: "Reset password" }));
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  requestReset.mockResolvedValue(PENDING);
  emailPause.mockResolvedValue(null);
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PasswordReset: the check that a reset request is a person", () => {
  afterEach(() => {
    delete window.turnstile;
  });

  it("holds Send code until the check passes, sends its token for a reset, and renders a fresh check after a refusal", async () => {
    const turnstile = fakeTurnstile();
    requestReset.mockRejectedValueOnce(new api.ApiError("down", 503, "bot_check_unavailable", { code: "bot_check_unavailable" }));
    render(<PasswordReset status={{ bot_check: { site_key: "site-key" } }} signInHref="/login" onSignedIn={vi.fn()} />);
    await user.type(screen.getByLabelText("Email"), "pat@example.com");
    const send = screen.getByRole("button", { name: "Send code" });
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Waiting for the check that you're a person")).toBeInTheDocument();
    await user.click(send);
    expect(requestReset).not.toHaveBeenCalled();
    await waitFor(() => expect(turnstile.rendered).toHaveLength(1));
    expect(turnstile.latest().options).toMatchObject({ sitekey: "site-key", action: "password_reset" });

    act(() => turnstile.latest().pass("tok-1"));
    await user.click(send);
    expect(requestReset).toHaveBeenCalledWith("pat@example.com", "tok-1");
    expect(await screen.findByRole("alert")).toHaveTextContent("The check isn't working right now");
    await waitFor(() => expect(turnstile.rendered).toHaveLength(2));
    expect(send).toBeEnabled();
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(send).toHaveFocus();
  });
});

describe("PasswordReset: a forgotten password, by a code emailed to the account", () => {
  it("asks for the address, then the code and a new password together, without saying whether the address has an account", async () => {
    renderReset();
    expect(screen.getByLabelText("Email")).toHaveFocus();
    const heading = await reachCodeStep();

    expect(requestReset).toHaveBeenCalledWith("pat@example.com");
    expect(heading).toHaveFocus();
    expect(heading.parentElement).toHaveTextContent("If an account uses this address, we sent it a code:pat@example.com");
    expect(codeBox()).toHaveAttribute("autocomplete", "one-time-code");
    expect(newPassword()).toHaveAttribute("autocomplete", "new-password");
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent("Reset password");
    expect(primaries()[0]).toBeDisabled();
    expect(screen.getByText("Enter the 6-digit code")).toBeInTheDocument();
    expect(JSON.parse(window.sessionStorage.getItem("sarati.password-reset") ?? "")).toMatchObject({
      challengeId: "ch-1",
      email: "pat@example.com",
    });
  });

  it("sets the new password and signs in, keeping no password and forgetting the reset", async () => {
    completeReset.mockResolvedValue(GRANT);
    const { onSignedIn } = renderReset();
    await reachCodeStep();

    await user.click(codeBox());
    await user.keyboard("123456");
    await user.type(newPassword(), "short");
    expect(screen.getByText("Password needs 7 more characters")).toBeInTheDocument();
    await user.clear(newPassword());
    await user.type(newPassword(), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Reset password" }));

    expect(completeReset).toHaveBeenCalledWith("ch-1", "123456", PASSWORD);
    expect(onSignedIn).toHaveBeenCalledWith(GRANT);
    expect(window.sessionStorage.getItem("sarati.password-reset")).toBeNull();
  });

  it.each([
    ["password_breached", "Choose a different password"],
    ["password_too_long", "Use a shorter password"],
  ])("puts a refused new password's error (%s) on the password, keeps the code, focuses the password, and stops calling it long enough", async (code, title) => {
    completeReset.mockRejectedValue(new api.ApiError("refused", 400, code, { code }));
    renderReset();
    await reachCodeStep();
    await enter("123456");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(title);
    expect(newPassword()).toHaveAttribute("aria-invalid", "true");
    expect(newPassword().getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
    expect(newPassword()).toHaveFocus();
    expect(codeBox()).toHaveValue("123456");
    expect(screen.queryByText("Long enough.")).not.toBeInTheDocument();
  });

  it("holds a password longer than the service takes, saying by how much, rather than cutting it short", async () => {
    renderReset();
    await reachCodeStep();
    await user.click(codeBox());
    await user.keyboard("123456");
    await user.click(newPassword());
    await user.paste("x".repeat(api.MAX_PASSWORD_LENGTH + 2));

    expect(newPassword()).toHaveValue("x".repeat(api.MAX_PASSWORD_LENGTH + 2));
    expect(screen.getByText("Password is 2 characters too long")).toBeInTheDocument();
    expect(screen.getByText(`At most ${api.MAX_PASSWORD_LENGTH} characters.`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset password" })).toBeDisabled();
    await user.keyboard("{Backspace}{Backspace}");
    expect(screen.getByText("Long enough.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset password" })).toBeEnabled();
  });

  it("fills in the address the sign-in it came from offered, and sends the code there", async () => {
    offerResetEmail("lee@example.com");
    renderReset();
    expect(screen.getByLabelText("Email")).toHaveValue("lee@example.com");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    expect(requestReset).toHaveBeenCalledWith("lee@example.com");
    expect(offeredResetEmail()).toBe("");
  });

  it("takes an offered address for one visit only, so a later visit, or the next person at this tab, starts empty", () => {
    offerResetEmail("lee@example.com");
    renderReset();
    expect(screen.getByLabelText("Email")).toHaveValue("lee@example.com");
    expect(offeredResetEmail()).toBe("");
    cleanup();

    renderReset();
    expect(screen.getByLabelText("Email")).toHaveValue("");
  });

  it("says a wrong code is wrong and how many tries are left, clearing only the code", async () => {
    completeReset.mockRejectedValue(new api.ApiError("wrong", 400, "code_invalid", { code: "code_invalid", attempts_left: 3 }));
    renderReset();
    await reachCodeStep();
    await enter("111111");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("That code isn't right");
    expect(alert).toHaveTextContent("3 tries left.");
    expect(codeBox()).toHaveValue("");
    expect(codeBox()).toHaveFocus();
    expect(newPassword()).toHaveValue(PASSWORD);
  });

  it("starts again from the address, kept, once the last try is spent", async () => {
    completeReset.mockRejectedValue(new api.ApiError("wrong", 400, "code_invalid", { code: "code_invalid", attempts_left: 0 }));
    renderReset();
    await reachCodeStep();
    await enter("111111");

    expect(await screen.findByRole("heading", { name: "That code isn't right" })).toHaveFocus();
    expect(screen.getByText("That was the last try for this reset.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start again" }));
    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
    expect(window.sessionStorage.getItem("sarati.password-reset")).toBeNull();
  });

  it("counts down to resending, then sends a new code", async () => {
    resendReset.mockResolvedValue({ ...PENDING, resends_left: 1 });
    renderReset();
    await reachCodeStep();

    expect(screen.getByText("Resend in 30s")).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    await user.click(screen.getByRole("button", { name: "Resend code" }));

    expect(resendReset).toHaveBeenCalledWith("ch-1");
    expect(await screen.findByText("New code sent. The one before it no longer works.")).toBeInTheDocument();
  });

  it("explains that an owner sets the password when the instance stops sending mail, offering only the way back to sign in, and starts afresh once it shows again", async () => {
    completeReset.mockRejectedValue(
      new api.ApiError("off", 404, "password_reset_unavailable", { code: "password_reset_unavailable" }),
    );
    renderReset();
    await reachCodeStep();
    await enter("123456");

    expect(await screen.findByRole("heading", { name: "Password reset isn't available" })).toHaveFocus();
    expect(primaries()).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/login");
    expect(screen.queryByRole("button", { name: /Start again|Use a different email/ })).not.toBeInTheDocument();
    cleanup();

    renderReset();
    expect(screen.getByRole("heading", { name: "Reset your password" })).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveValue("");
    expect(window.sessionStorage.getItem("sarati.password-reset")).toBeNull();
  });

  it("says no code was sent while this Sarati's email is paused, and, on the code step, that a code that hasn't arrived won't, until the pause it saw is over", async () => {
    requestReset.mockRejectedValueOnce(
      new api.ApiError("paused", 503, "mail_unavailable", { code: "mail_unavailable", retry_after_s: 45 }),
    );
    renderReset();
    await user.type(screen.getByLabelText("Email"), "pat@example.com");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    const refused = await screen.findByRole("alert");
    expect(refused).toHaveTextContent("Email isn't working right now");
    expect(refused).toHaveTextContent("This Sarati can't send email through its provider, so no code was sent. Try again in 45 seconds.");

    emailPause
      .mockResolvedValueOnce({ code: "mail_unavailable", retry_after_s: 60 })
      .mockRejectedValue(new Error("Can't reach the Sarati server."));
    await user.click(screen.getByRole("button", { name: "Send code" }));
    await screen.findByRole("heading", { name: "Check your email" });
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("Email can't be sent right now");
    expect(notice).toHaveTextContent("so if your code hasn't arrived, it won't. Try again in 1 minute.");
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("comes back to the code step after a reload, with the address it was sent to", async () => {
    renderReset();
    await reachCodeStep();
    cleanup();

    renderReset();
    expect(screen.getByRole("heading", { name: "Check your email" })).toBeInTheDocument();
    expect(screen.getByText("pat@example.com")).toBeInTheDocument();
  });

  it("says the code's life in the whole seconds the service counts, then counts it down, across a reload too", async () => {
    renderReset();
    await reachCodeStep();
    expect(screen.getByText("The code expires in 10 minutes. If it isn't in your inbox, check spam.")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(4 * 60_000 + 1_000));
    expect(screen.getByText("The code expires in 5 minutes. If it isn't in your inbox, check spam.")).toBeInTheDocument();
    cleanup();

    renderReset();
    expect(screen.getByText("The code expires in 5 minutes. If it isn't in your inbox, check spam.")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(6 * 60_000));
    expect(screen.getByText("This code has expired.")).toBeInTheDocument();
  });

  it("counts a refused resend's wait down in its alert and beside Resend, then offers Resend again", async () => {
    resendReset.mockRejectedValueOnce(
      new api.ApiError("no more", 429, "too_many_codes", { code: "too_many_codes", retry_after_s: 3480 }, 3480),
    );
    renderReset();
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(30_000));

    await user.click(screen.getByRole("button", { name: "Resend code" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again in 58 minutes.");
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000 + 30_000));
    expect(screen.getByRole("alert")).toHaveTextContent("Try again in 48 minutes.");
    expect(screen.getByText("Resend in 48 minutes")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(48 * 60_000));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resend code" })).toBeInTheDocument();
  });

  it.each([
    ["the last try was wrong", "verify", new api.ApiError("wrong", 400, "code_invalid", { code: "code_invalid", attempts_left: 0, retry_after_s: 3480 }), "That code isn't right", "That was the last try for this reset."],
    ["the reset ran out of time", "resend", new api.ApiError("expired", 400, "code_expired", { code: "code_expired", retry_after_s: 3480 }), "This reset has expired", "Its codes can't be used any more."],
  ] as const)(
    "offers starting again only once its address may be sent a code, when %s, and keeps that across a reload",
    async (_, during, refusal, title, why) => {
      completeReset.mockRejectedValue(refusal);
      resendReset.mockRejectedValue(refusal);
      renderReset();
      await reachCodeStep();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      if (during === "verify") await enter("333333");
      else await user.click(screen.getByRole("button", { name: "Resend code" }));

      const heading = await screen.findByRole("heading", { name: title });
      expect(heading).toHaveFocus();
      expect(heading.parentElement).toHaveTextContent(`${why} You can start again in 58 minutes.`);
      expect(screen.queryByRole("button", { name: "Start again" })).not.toBeInTheDocument();
      expect(primaries()).toHaveLength(1);
      expect(primaries()[0]).toHaveTextContent("Use a different email");
      cleanup();

      renderReset();
      expect(screen.getByRole("heading", { name: title })).toHaveFocus();
      expect(screen.queryByLabelText("Verification code")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("New password")).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(3_481_000));
      expect(screen.getByRole("heading", { name: title }).parentElement).not.toHaveTextContent("You can start again");
      await user.click(screen.getByRole("button", { name: "Start again" }));
      expect(screen.getByLabelText("Email")).toBeInTheDocument();
      expect(window.sessionStorage.getItem("sarati.password-reset")).toBeNull();
    },
  );
});

describe("PasswordReset: an account with two-step verification on", () => {
  const completeStep = vi.mocked(api.completeSecondFactor);
  const resume = vi.mocked(session.resumeSession);
  const STEP: api.SecondFactorRequired = { second_factor_required: true, second_factor_token: "sf-1", expires_in: 300, expires_at: "" };

  beforeEach(() => {
    completeStep.mockReset();
    resume.mockReset().mockResolvedValue("none");
  });

  it("sets the new password, then asks for the app's code to sign in, the reset forgotten", async () => {
    completeReset.mockResolvedValue(STEP);
    completeStep.mockResolvedValue(GRANT);
    const { onSignedIn } = renderReset();
    await reachCodeStep();
    await enter("123456");

    const heading = await screen.findByRole("heading", { name: "Two-step verification" });
    expect(heading).toHaveFocus();
    expect(screen.getByText(/^Your new password is set\. To finish signing in, enter the 6-digit code/)).toBeInTheDocument();
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(PASSWORD);
    expect(onSignedIn).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText("Authenticator code"));
    await user.keyboard("654321");

    expect(completeStep).toHaveBeenCalledWith("sf-1", { totp: "654321" });
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(GRANT));
  });

  it("takes the step up again after a reload, never the spent reset, and goes back to sign in by its link", async () => {
    completeReset.mockResolvedValue(STEP);
    renderReset();
    await reachCodeStep();
    await enter("123456");
    await screen.findByRole("heading", { name: "Two-step verification" });
    cleanup();

    renderReset();
    expect(await screen.findByLabelText("Authenticator code")).toBeInTheDocument();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("heading", { name: "Check your email" })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/login");
  });

  it("signs in with the session a code already opened, after a reload", async () => {
    completeReset.mockResolvedValue(STEP);
    renderReset();
    await reachCodeStep();
    await enter("123456");
    await screen.findByRole("heading", { name: "Two-step verification" });
    cleanup();

    resume.mockResolvedValue("held");
    const { onSignedIn } = renderReset();
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(null));
  });
});

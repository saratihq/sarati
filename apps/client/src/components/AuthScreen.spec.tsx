import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { AuthScreen, type AuthScreenProps } from "@/components/AuthScreen";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  localRegister: vi.fn(),
  verifySignUp: vi.fn(),
  resendSignUpCode: vi.fn(),
}));

const register = vi.mocked(api.localRegister);
const verify = vi.mocked(api.verifySignUp);
const resend = vi.mocked(api.resendSignUpCode);

const GRANT = { access_token: "t", session_expires_at: "", joined_org_id: "org-1" } as unknown as api.LocalSessionGrant;
const PENDING: api.PendingSignUp = { challenge_id: "ch-1", resend_after: 30, expires_in: 600, resends_left: 2 };
const PASSWORD = "a-long-enough-passphrase";
const primaries = () => document.querySelectorAll('[data-slot="button"][data-variant="ai"]');
const codeBox = () => screen.getByLabelText("Verification code");

function renderJoin(overrides: Partial<AuthScreenProps> = {}) {
  const onSignedIn = vi.fn();
  render(
    <AuthScreen
      password
      sso={false}
      kind="register"
      documentTitle="Join organization"
      title="Join Acme"
      subtitle="Create your account."
      submitLabel="Create account & join"
      status={{}}
      inviteToken="inv-1"
      returnTo="/join/inv-1"
      signInHref="/login?redirect_url=%2Fjoin%2Finv-1"
      onSignedIn={onSignedIn}
      {...overrides}
    />,
  );
  return { onSignedIn };
}

let user: ReturnType<typeof userEvent.setup>;

async function signUp() {
  await user.type(screen.getByLabelText("Name"), "Pat");
  await user.type(screen.getByLabelText("Email"), "pat@example.com");
  await user.type(screen.getByLabelText("Password"), PASSWORD);
  await user.click(screen.getByRole("button", { name: "Create account & join" }));
}

async function reachCodeStep() {
  await signUp();
  return screen.findByRole("heading", { name: "Check your email" });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  register.mockResolvedValue(PENDING);
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AuthScreen: confirming a sign-up's address", () => {
  it("asks for the code sent to the address, with focus on the step, one primary, and the password kept nowhere", async () => {
    renderJoin();
    const heading = await reachCodeStep();

    expect(register).toHaveBeenCalledWith({ email: "pat@example.com", password: PASSWORD, name: "Pat", invite_token: "inv-1" });
    expect(heading).toHaveFocus();
    expect(screen.getByText("pat@example.com")).toBeInTheDocument();
    expect(heading.parentElement).toHaveTextContent("We sent a 6-digit code to pat@example.com");
    expect(codeBox()).toHaveAttribute("autocomplete", "one-time-code");
    expect(codeBox()).toHaveAttribute("inputmode", "numeric");
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent("Continue");
    expect(primaries()[0]).toBeDisabled();
    expect(screen.getByText("The code expires in 10 minutes. If it isn't in your inbox, check spam.")).toBeInTheDocument();
    const kept = window.sessionStorage.getItem("sarati.sign-up-code") ?? "";
    expect(JSON.parse(kept)).toMatchObject({ challengeId: "ch-1", email: "pat@example.com", inviteToken: "inv-1" });
    expect(kept).not.toContain(PASSWORD);
  });

  it("takes a pasted code with spaces in it and opens the account on its own", async () => {
    verify.mockResolvedValue(GRANT);
    const { onSignedIn } = renderJoin();
    await reachCodeStep();

    await user.click(codeBox());
    await user.paste("123 456");

    expect(verify).toHaveBeenCalledWith("ch-1", "123456");
    expect(onSignedIn).toHaveBeenCalledWith(GRANT);
    expect(window.sessionStorage.getItem("sarati.sign-up-code")).toBeNull();
  });

  it("says a wrong code is wrong and how many tries are left, links the error to the box, and keeps focus there", async () => {
    verify.mockRejectedValue(new api.ApiError("wrong", 400, "code_invalid", { code: "code_invalid", attempts_left: 3 }));
    renderJoin();
    await reachCodeStep();

    await user.click(codeBox());
    await user.keyboard("111111");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("That code isn't right");
    expect(alert).toHaveTextContent("3 tries left.");
    expect(codeBox()).toHaveValue("");
    expect(codeBox()).toHaveAttribute("aria-invalid", "true");
    expect(codeBox().getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
    expect(codeBox()).toHaveFocus();
  });

  it("counts down to resending, then sends a new code and starts counting again", async () => {
    resend.mockResolvedValue({ ...PENDING, resends_left: 1 });
    renderJoin();
    await reachCodeStep();

    expect(screen.getByText("Resend in 30s")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resend code" })).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByText("Resend in 20s")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(20_000));

    await user.click(screen.getByRole("button", { name: "Resend code" }));
    expect(resend).toHaveBeenCalledWith("ch-1");
    expect(await screen.findByText("Resend in 30s")).toBeInTheDocument();
    expect(screen.getByText("New code sent. The one before it no longer works.")).toBeInTheDocument();
    expect(codeBox()).toHaveFocus();
  });

  it("offers no new code until the wait a refusal names is over, however long", async () => {
    resend.mockRejectedValueOnce(
      new api.ApiError("no more", 429, "too_many_codes", { code: "too_many_codes", retry_after_s: 3480 }, 3480),
    );
    renderJoin();
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(30_000));

    await user.click(screen.getByRole("button", { name: "Resend code" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Try again in 58 minutes.");
    expect(screen.queryByRole("button", { name: "Resend code" })).not.toBeInTheDocument();
    expect(screen.getByText("Resend in 58 minutes")).toBeInTheDocument();
    expect(screen.queryByText("You can ask for a new code now.")).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3_481_000));
    expect(screen.getByRole("button", { name: "Resend code" })).toBeInTheDocument();
  });

  it("says the code's life in the whole seconds the service counts, then counts it down, across a reload too", async () => {
    renderJoin();
    await reachCodeStep();
    cleanup();
    await act(() => vi.advanceTimersByTimeAsync(500));

    renderJoin();
    expect(screen.getByText("The code expires in 10 minutes. If it isn't in your inbox, check spam.")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(4 * 60_000 + 1_000));
    expect(screen.getByText("The code expires in 5 minutes. If it isn't in your inbox, check spam.")).toBeInTheDocument();
    cleanup();

    renderJoin();
    expect(screen.getByText("The code expires in 5 minutes. If it isn't in your inbox, check spam.")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(6 * 60_000));
    expect(screen.getByText("This code has expired.")).toBeInTheDocument();
  });

  it("clears a new code's notice once a later resend is refused, and counts the refusal's wait down beside Resend", async () => {
    resend.mockResolvedValueOnce({ ...PENDING, resends_left: 1 });
    resend.mockRejectedValueOnce(
      new api.ApiError("no more", 429, "too_many_codes", { code: "too_many_codes", retry_after_s: 3480 }, 3480),
    );
    renderJoin();
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    await user.click(screen.getByRole("button", { name: "Resend code" }));
    expect(await screen.findByText("New code sent. The one before it no longer works.")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(31_000));

    await user.click(screen.getByRole("button", { name: "Resend code" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again in 58 minutes.");
    expect(screen.queryByText("New code sent. The one before it no longer works.")).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000 + 30_000));
    expect(screen.getByRole("alert")).toHaveTextContent("Try again in 48 minutes.");
    expect(screen.getByText("Resend in 48 minutes")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(48 * 60_000));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resend code" })).toBeInTheDocument();
  });

  it("says how long a code sent late in its sign-up really works, never rounding up", async () => {
    resend.mockResolvedValue({ ...PENDING, expires_in: 299, resends_left: 1 });
    renderJoin();
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(30_000));

    await user.click(screen.getByRole("button", { name: "Resend code" }));
    expect(await screen.findByText("The code expires in 4 minutes. If it isn't in your inbox, check spam.")).toBeInTheDocument();

    resend.mockResolvedValue({ ...PENDING, expires_in: 59, resends_left: 0 });
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    await user.click(screen.getByRole("button", { name: "Resend code" }));
    expect(
      await screen.findByText("The code expires in less than a minute. If it isn't in your inbox, check spam."),
    ).toBeInTheDocument();
  });

  it.each([
    ["the invite was revoked", "verify", new api.ApiError("closed", 403, "signup_closed", { code: "signup_closed" }), "This sign-up isn't open"],
    ["the last try was wrong", "verify", new api.ApiError("wrong", 400, "code_invalid", { code: "code_invalid", attempts_left: 0 }), "That code isn't right"],
    ["the invite was revoked before a resend", "resend", new api.ApiError("closed", 403, "signup_closed", { code: "signup_closed" }), "This sign-up isn't open"],
    ["the sign-up ran out of time", "resend", new api.ApiError("expired", 400, "code_expired", { code: "code_expired" }), "This sign-up has expired"],
  ] as const)("offers only starting again once %s, with focus on what happened", async (_, during, refusal, title) => {
    verify.mockRejectedValue(refusal);
    resend.mockRejectedValue(refusal);
    renderJoin();
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(30_000));

    if (during === "verify") {
      await user.click(codeBox());
      await user.keyboard("333333");
    } else {
      await user.click(screen.getByRole("button", { name: "Resend code" }));
    }

    expect(await screen.findByRole("heading", { name: title })).toHaveFocus();
    expect(screen.queryByLabelText("Verification code")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resend|Continue|Send a new code/ })).not.toBeInTheDocument();
    expect(primaries()).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Start again" }));
    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
  });

  it.each([
    ["the last try was wrong", "verify", new api.ApiError("wrong", 400, "code_invalid", { code: "code_invalid", attempts_left: 0, retry_after_s: 3480 }), "That code isn't right", "That was the last try for this sign-up."],
    ["the sign-up ran out of time", "resend", new api.ApiError("expired", 400, "code_expired", { code: "code_expired", retry_after_s: 3480 }), "This sign-up has expired", "Its codes can't be used any more."],
  ] as const)(
    "offers starting again only once its address may be sent a code, when %s, and keeps that across a reload",
    async (_, during, refusal, title, why) => {
      verify.mockRejectedValue(refusal);
      resend.mockRejectedValue(refusal);
      renderJoin();
      await reachCodeStep();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      if (during === "verify") {
        await user.click(codeBox());
        await user.keyboard("333333");
      } else {
        await user.click(screen.getByRole("button", { name: "Resend code" }));
      }

      const heading = await screen.findByRole("heading", { name: title });
      expect(heading).toHaveFocus();
      expect(heading.parentElement).toHaveTextContent(`${why} You can start again in 58 minutes.`);
      expect(screen.queryByRole("button", { name: "Start again" })).not.toBeInTheDocument();
      expect(primaries()).toHaveLength(1);
      expect(primaries()[0]).toHaveTextContent("Use a different email");
      cleanup();

      renderJoin();
      expect(screen.getByRole("heading", { name: title })).toHaveFocus();
      expect(screen.queryByLabelText("Verification code")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Resend|Continue|Send a new code/ })).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(3_481_000));
      expect(screen.getByRole("heading", { name: title }).parentElement).not.toHaveTextContent("You can start again");
      expect(primaries()).toHaveLength(1);
      await user.click(screen.getByRole("button", { name: "Start again" }));
      expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
      expect(window.sessionStorage.getItem("sarati.sign-up-code")).toBeNull();
    },
  );

  it("sends an address another account took meanwhile to sign in, and nowhere else but back", async () => {
    verify.mockRejectedValue(new api.ApiError("taken", 409, "email_taken", { code: "email_taken" }));
    renderJoin();
    await reachCodeStep();

    await user.click(codeBox());
    await user.keyboard("444444");

    expect(await screen.findByRole("heading", { name: "You already have an account" })).toHaveFocus();
    expect(screen.queryByLabelText("Verification code")).not.toBeInTheDocument();
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveAttribute("href", "/login?redirect_url=%2Fjoin%2Finv-1");
    expect(screen.getByRole("button", { name: "Use a different email" })).toBeInTheDocument();
  });

  it("names a throttled verify's wait until it passes without holding Resend, and holds Resend for an expired code until its address may be sent one", async () => {
    verify.mockRejectedValueOnce(new api.ApiError("Rate limit exceeded.", 429, undefined, {}, 42));
    verify.mockRejectedValueOnce(new api.ApiError("expired", 400, "code_expired", { code: "code_expired", retry_after_s: 2400 }));
    renderJoin();
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(31_000));

    await user.click(codeBox());
    await user.keyboard("444444");
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again in 42 seconds.");
    expect(screen.getByRole("button", { name: "Resend code" })).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(43_000));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await user.keyboard("555555");
    expect(await screen.findByRole("alert")).toHaveTextContent("No new code can be sent for now. Try again in 40 minutes.");
    expect(screen.queryByRole("button", { name: /Resend code|Send a new code/ })).not.toBeInTheDocument();
    expect(screen.getByText("Resend in 40 minutes")).toBeInTheDocument();
  });

  it("offers a new code for an expired one, and starting again once no codes are left", async () => {
    verify.mockRejectedValue(new api.ApiError("expired", 400, "code_expired", { code: "code_expired" }));
    renderJoin();
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(30_000));

    await user.click(codeBox());
    await user.keyboard("222222");
    expect(await screen.findByRole("alert")).toHaveTextContent("This code has expired");
    expect(screen.getByRole("button", { name: "Send a new code" })).toBeInTheDocument();

    resend.mockRejectedValue(new api.ApiError("no more", 429, "too_many_codes", { code: "too_many_codes" }));
    await user.click(screen.getByRole("button", { name: "Send a new code" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No more codes for this sign-up");
    await user.click(screen.getByRole("button", { name: "Start again" }));
    expect(screen.getByLabelText("Email")).toBeInTheDocument();
  });

  it("goes back to the form for a different email with the name and address kept and the password cleared", async () => {
    renderJoin();
    await reachCodeStep();

    await user.click(screen.getByRole("button", { name: "Use a different email" }));

    expect(screen.getByLabelText("Name")).toHaveValue("Pat");
    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    expect(window.sessionStorage.getItem("sarati.sign-up-code")).toBeNull();
  });

  it("comes back to the code step after a reload for the same invite only, its name and address still there to go back to", async () => {
    renderJoin();
    await reachCodeStep();
    cleanup();
    window.sessionStorage.setItem(
      "sarati.sign-up-code",
      JSON.stringify({
        ...JSON.parse(window.sessionStorage.getItem("sarati.sign-up-code") ?? "{}"),
        resendAt: Date.now() + 5_000,
      }),
    );

    renderJoin();
    expect(screen.getByRole("heading", { name: "Check your email" })).toBeInTheDocument();
    expect(screen.getByText("Resend in 5s")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Use a different email" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Pat");
    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    cleanup();

    renderJoin();
    await reachCodeStep();
    cleanup();

    renderJoin({ inviteToken: "inv-2" });
    expect(screen.getByRole("heading", { name: "Join Acme" })).toBeInTheDocument();
  });

  it("keeps every field and the button focusable while it creates the account, so focus stays where it was when it fails", async () => {
    let refuse: (err: unknown) => void = () => undefined;
    register.mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)));
    renderJoin();
    await user.type(screen.getByLabelText("Name"), "Pat");
    await user.type(screen.getByLabelText("Email"), "pat@example.com");
    await user.type(screen.getByLabelText("Password"), PASSWORD);
    const submit = screen.getByRole("button", { name: "Create account & join" });
    await user.click(submit);

    const creating = screen.getByRole("button", { name: "Creating account..." });
    expect(creating).toHaveFocus();
    expect(creating).not.toBeDisabled();
    expect(creating).toHaveAttribute("aria-disabled", "true");
    for (const label of ["Name", "Email", "Password"]) {
      expect(screen.getByLabelText(label)).not.toBeDisabled();
      expect(screen.getByLabelText(label)).toHaveAttribute("readonly");
    }
    await user.click(creating);
    expect(register).toHaveBeenCalledTimes(1);

    await act(async () => refuse(new api.ApiError("closed", 403, "signup_closed", { code: "signup_closed" })));
    expect(await screen.findByRole("alert")).toHaveTextContent("This sign-up isn't open");
    expect(screen.getByRole("button", { name: "Create account & join" })).toHaveFocus();
    expect(screen.getByLabelText("Name")).toHaveAttribute("maxlength", "80");
  });

  it("names the throttler's wait when it gives one, and sends an existing address to sign in", async () => {
    register.mockRejectedValueOnce(new api.ApiError("Rate limit exceeded.", 429, undefined, {}, 42));
    renderJoin();
    await signUp();
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again in 42 seconds.");
    expect(screen.getByLabelText("Email").getAttribute("aria-describedby")).toBe("local-auth-error");

    register.mockRejectedValueOnce(new api.ApiError("taken", 409, "email_taken", { code: "email_taken" }));
    await user.click(screen.getByRole("button", { name: "Create account & join" }));
    expect(await screen.findByRole("link", { name: "Sign in instead" })).toHaveAttribute(
      "href",
      "/login?redirect_url=%2Fjoin%2Finv-1",
    );
  });
});

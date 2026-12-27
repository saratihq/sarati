import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as session from "@/api/session";
import { AuthScreen, type AuthScreenProps } from "@/components/AuthScreen";
import { columnWidth, fakeTurnstile } from "@/components/BotCheck.fake";
import { focusAsShown } from "@/components/focusAsShown.testing";
import * as flow from "@/lib/providerFlow";
import { EMAIL_PAUSE_LOOK_MS, EMAIL_PAUSE_WATCH_MS } from "@/lib/useEmailPause";
import { keepSecondFactorStep } from "@/lib/secondFactor";
import { offeredResetEmail } from "@/lib/resetEmail";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  localRegister: vi.fn(),
  verifySignUp: vi.fn(),
  resendSignUpCode: vi.fn(),
  localLogin: vi.fn(),
  completePasswordReset: vi.fn(),
  completeSecondFactor: vi.fn(),
  getEmailPause: vi.fn(),
}));

vi.mock("@/api/session", async (importOriginal) => ({
  ...(await importOriginal<typeof session>()),
  resumeSession: vi.fn(),
}));

vi.mock("@/lib/providerFlow", async (importOriginal) => ({
  ...(await importOriginal<typeof flow>()),
  beginProviderFlow: vi.fn(),
}));

const beginFlow = vi.mocked(flow.beginProviderFlow);
const register = vi.mocked(api.localRegister);
const verify = vi.mocked(api.verifySignUp);
const resend = vi.mocked(api.resendSignUpCode);
const emailPause = vi.mocked(api.getEmailPause);
const LIMIT_SPENT: api.EmailPause = { code: "mail_daily_limit_reached", retry_after_s: 5 * 3600 };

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
      providers={[]}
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

async function signUpTyped() {
  await user.type(screen.getByLabelText("Name"), "Pat");
  await user.type(screen.getByLabelText("Email"), "pat@example.com");
  await user.type(screen.getByLabelText("Password"), PASSWORD);
}

async function reachCodeStep() {
  await signUp();
  return screen.findByRole("heading", { name: "Check your email" });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  register.mockResolvedValue(PENDING);
  emailPause.mockResolvedValue(null);
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AuthScreen: the ways in", () => {
  it("stacks Google, GitHub and single sign-on above the form under an or, the form's button the one primary", () => {
    renderJoin({ providers: ["google", "github", "oidc"] });
    const doors = screen.getAllByRole("button", { name: /^Continue with / }).map((b) => b.textContent);
    expect(doors).toEqual(["Continue with Google", "Continue with GitHub", "Continue with single sign-on"]);
    expect(screen.getByRole("separator")).toHaveTextContent("or");
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent("Create account & join");
  });

  it("carries the invite through the provider the person picks", async () => {
    beginFlow.mockResolvedValue();
    renderJoin({ providers: ["google", "github"] });
    await user.click(screen.getByRole("button", { name: "Continue with GitHub" }));
    expect(beginFlow).toHaveBeenCalledWith("github", { purpose: "sign_in", returnTo: "/join/inv-1", inviteToken: "inv-1" });
  });

  it("makes a lone provider the primary action, except Google, whose G stays off the brand fill", () => {
    renderJoin({ password: false, providers: ["github"] });
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent("Continue with GitHub");
    cleanup();
    renderJoin({ password: false, providers: ["google"] });
    expect(primaries()).toHaveLength(0);
    expect(screen.queryByRole("separator")).toBeNull();
  });

  it("says why a provider couldn't start, and lets the person try again", async () => {
    beginFlow.mockRejectedValueOnce(new Error("Can't reach Google."));
    renderJoin({ providers: ["google"] });
    const google = screen.getByRole("button", { name: "Continue with Google" });
    await user.click(google);
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach Google.");
    expect(google).toBeEnabled();
  });
});

describe("AuthScreen: the check that a sign-up is a person", () => {
  const CHECKED = { bot_check: { site_key: "site-key" }, open_signup: ["password", "google"] as api.OpenSignUpDoor[] };
  let turnstile: ReturnType<typeof fakeTurnstile>;

  beforeEach(() => {
    turnstile = fakeTurnstile();
    beginFlow.mockResolvedValue();
  });

  afterEach(() => {
    delete window.turnstile;
  });

  const checks = (count: number) => waitFor(() => expect(turnstile.rendered).toHaveLength(count));
  const waitingLine = "Waiting for the check that you're a person";

  it("holds the email sign-up until its check passes, keeping the button in reach, then sends its token once and renders a fresh check", async () => {
    register.mockRejectedValueOnce(new api.ApiError("no", 400, "bot_check_failed", { code: "bot_check_failed" }));
    renderJoin({ providers: ["google"], status: CHECKED });
    await signUpTyped();
    const create = screen.getByRole("button", { name: "Create account & join" });
    expect(create).toBeEnabled();
    expect(create).toHaveAttribute("aria-disabled", "true");
    expect(screen.getAllByText(waitingLine)).toHaveLength(1);
    await checks(1);
    expect(turnstile.latest().options).toMatchObject({ sitekey: "site-key", action: "sign_up", appearance: "always" });
    await user.click(create);
    expect(register).not.toHaveBeenCalled();

    act(() => turnstile.latest().pass("tok-1"));
    expect(create).not.toHaveAttribute("aria-disabled");
    await user.click(create);
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ bot_token: "tok-1", invite_token: "inv-1" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Complete the check and try again");
    await checks(2);
    expect(create).toBeEnabled();
    expect(create).toHaveAttribute("aria-disabled", "true");
    expect(create).toHaveFocus();
  });

  it("never holds a provider button for the form's check, and runs a fresh check of its own as one is pressed", async () => {
    renderJoin({ providers: ["google"], status: CHECKED });
    await checks(1);
    const google = screen.getByRole("button", { name: "Continue with Google" });
    expect(google).toBeEnabled();
    expect(google).not.toHaveAttribute("aria-disabled");
    await user.click(google);
    expect(google).toHaveTextContent("Checking you're a person...");
    await checks(2);
    expect(turnstile.latest().options).toMatchObject({ sitekey: "site-key", action: "sign_up", appearance: "interaction-only" });
    expect(beginFlow).not.toHaveBeenCalled();
    act(() => turnstile.latest().pass("tok-g"));
    await waitFor(() =>
      expect(beginFlow).toHaveBeenCalledWith("google", {
        purpose: "sign_in",
        returnTo: "/join/inv-1",
        inviteToken: "inv-1",
        botToken: "tok-g",
      }),
    );
  });

  it("asks the person only when Turnstile needs them, and goes on without a token when the check can't finish", async () => {
    renderJoin({ kind: "signin", password: false, providers: ["google"], status: CHECKED, inviteToken: undefined, returnTo: "/" });
    await act(() => Promise.resolve());
    expect(turnstile.rendered).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Continue with Google" }));
    await checks(1);
    act(() => turnstile.latest().ask());
    expect(screen.getByRole("status")).toHaveTextContent("Confirm you're a person to continue.");
    act(() => turnstile.latest().fail());
    await waitFor(() => expect(beginFlow).toHaveBeenCalledWith("google", { purpose: "sign_in", returnTo: "/", inviteToken: undefined }));
    expect(screen.queryByText("Confirm you're a person to continue.")).toBeNull();
  });

  it("goes on without a token when a check that needs no answer hasn't finished in 15 seconds", async () => {
    renderJoin({ password: false, providers: ["github"], status: CHECKED });
    await user.click(screen.getByRole("button", { name: "Continue with GitHub" }));
    await checks(1);
    await act(() => vi.advanceTimersByTimeAsync(14_000));
    expect(beginFlow).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(beginFlow).toHaveBeenCalledWith("github", { purpose: "sign_in", returnTo: "/join/inv-1", inviteToken: "inv-1" });
  });

  it("waits for a person still answering the check past 15 seconds, then carries their token", async () => {
    renderJoin({ password: false, providers: ["github"], status: CHECKED });
    await user.click(screen.getByRole("button", { name: "Continue with GitHub" }));
    await checks(1);
    act(() => turnstile.latest().ask());
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(beginFlow).not.toHaveBeenCalled();
    act(() => turnstile.latest().pass("tok-asked"));
    await waitFor(() =>
      expect(beginFlow).toHaveBeenCalledWith("github", {
        purpose: "sign_in",
        returnTo: "/join/inv-1",
        inviteToken: "inv-1",
        botToken: "tok-asked",
      }),
    );
  });

  it("runs no check for single sign-on, nor on a sign-in for a provider closed to strangers", async () => {
    renderJoin({ password: false, providers: ["oidc"], status: CHECKED });
    await user.click(screen.getByRole("button", { name: "Continue with single sign-on" }));
    expect(beginFlow).toHaveBeenLastCalledWith("oidc", { purpose: "sign_in", returnTo: "/join/inv-1", inviteToken: "inv-1" });
    cleanup();
    renderJoin({ kind: "signin", password: false, providers: ["github"], status: CHECKED, inviteToken: undefined, returnTo: "/" });
    await user.click(screen.getByRole("button", { name: "Continue with GitHub" }));
    expect(beginFlow).toHaveBeenLastCalledWith("github", { purpose: "sign_in", returnTo: "/", inviteToken: undefined });
    expect(turnstile.rendered).toHaveLength(0);
  });

  it("says when the check can't finish, holds the button for another try, and renders it again on Try again", async () => {
    renderJoin({ status: CHECKED });
    await signUpTyped();
    await checks(1);
    act(() => turnstile.latest().fail());
    expect(screen.getByRole("alert")).toHaveTextContent("The check that you're a person couldn't finish.");
    expect(screen.getByText("Try the check that you're a person again")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await checks(2);
    expect(screen.getByText(waitingLine)).toBeInTheDocument();
  });

  it("fits the check to its column: compact under 300 pixels, flexible from 300", async () => {
    const restore = columnWidth(278);
    renderJoin({ status: CHECKED });
    await checks(1);
    expect(turnstile.latest().options.size).toBe("compact");
    cleanup();
    restore();
    const wider = columnWidth(300);
    renderJoin({ status: CHECKED });
    await checks(2);
    expect(turnstile.latest().options.size).toBe("flexible");
    wider();
  });

  it("renders no check where the instance has none", async () => {
    renderJoin({ providers: ["google"], status: { open_signup: ["password"] } });
    await user.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(turnstile.rendered).toHaveLength(0);
    expect(beginFlow).toHaveBeenCalledWith("google", { purpose: "sign_in", returnTo: "/join/inv-1", inviteToken: "inv-1" });
  });

  it.each(["invite_email_mismatch", "signup_closed"])(
    "offers to go on without the invite when the invite refuses an address that can make an account of its own (%s)",
    async (code) => {
      register.mockRejectedValueOnce(new api.ApiError("no", 403, code, { code, own_account: true }));
      renderJoin({ withoutInviteHref: "/signup" });
      await signUp();
      expect(await screen.findByRole("link", { name: "Continue without the invite" })).toHaveAttribute("href", "/signup");
      if (code === "signup_closed") {
        expect(screen.getByRole("alert")).toHaveTextContent("This invite can't be used with this address");
        expect(screen.getByRole("alert")).toHaveTextContent("You can still make an account of your own.");
        expect(screen.getByRole("alert")).not.toHaveTextContent("Accounts here are made through an invite");
      }
    },
  );

  it.each(["invite_email_mismatch", "signup_closed"])(
    "promises no account of its own, nor a way on without the invite, where the address can't make one (%s)",
    async (code) => {
      register.mockRejectedValueOnce(new api.ApiError("no", 403, code, { code, own_account: false }));
      renderJoin({ withoutInviteHref: "/signup" });
      await signUp();
      const alert = await screen.findByRole("alert");
      expect(alert).not.toHaveTextContent("account of your own");
      expect(screen.queryByRole("link", { name: "Continue without the invite" })).toBeNull();
      if (code === "signup_closed") {
        expect(alert).toHaveTextContent("This invite can't be used with this address");
        expect(alert).toHaveTextContent("Ask whoever invited you for a new one.");
      }
    },
  );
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

  it("gives the step's heading focus in the moment it shows it, so a key pressed at once starts from the step", async () => {
    renderJoin();
    const at = focusAsShown(() => screen.queryByRole("heading", { name: "Check your email" }));
    const heading = await reachCodeStep();
    expect(await at).toBe(heading);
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

  const EXPIRED = new api.ApiError("expired", 400, "code_expired", { code: "code_expired" });

  it("points to signing in when a code is refused as spent after one that got no answer, across a reload too", async () => {
    verify.mockRejectedValueOnce(new Error("Can't reach the Sarati server.")).mockRejectedValue(EXPIRED);
    renderJoin();
    await reachCodeStep();
    await user.click(codeBox());
    await user.keyboard("333333");
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach your instance");
    cleanup();
    renderJoin();
    await user.click(codeBox());
    await user.keyboard("333333");
    expect(await screen.findByRole("heading", { name: "Your account may already be made" })).toHaveFocus();
    expect(screen.getByRole("link", { name: "Sign in instead" })).toHaveAttribute("href", "/login?redirect_url=%2Fjoin%2Finv-1");
  });

  it("offers another code first when the unanswered one had run out by itself, and signing in once none can be sent", async () => {
    verify.mockRejectedValueOnce(new Error("Can't reach the Sarati server.")).mockRejectedValue(EXPIRED);
    resend.mockRejectedValue(EXPIRED);
    renderJoin();
    await reachCodeStep();
    await user.click(codeBox());
    await user.keyboard("333333");
    await act(() => vi.advanceTimersByTimeAsync(PENDING.expires_in * 1000));
    await user.click(codeBox());
    await user.keyboard("333333");
    expect(await screen.findByRole("alert")).toHaveTextContent("This code has expired");
    await user.click(screen.getByRole("button", { name: "Send a new code" }));
    expect(await screen.findByRole("heading", { name: "Your account may already be made" })).toBeInTheDocument();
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

  it("goes back to the open form where providers lead, after a reload too", async () => {
    renderJoin({ providers: ["google"], providersLead: true });
    await user.click(screen.getByRole("button", { name: "Continue with email" }));
    await reachCodeStep();
    await user.click(screen.getByRole("button", { name: "Use a different email" }));
    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
    await user.type(screen.getByLabelText("Password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Create account & join" }));
    await screen.findByRole("heading", { name: "Check your email" });
    cleanup();

    renderJoin({ providers: ["google"], providersLead: true });
    expect(screen.getByRole("heading", { name: "Check your email" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Use a different email" }));
    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
    expect(screen.getByLabelText("Email")).toHaveFocus();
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
    expect(await screen.findByRole("alert")).toHaveTextContent("This invite can't be used with this address");
    expect(screen.getByRole("button", { name: "Create account & join" })).toHaveFocus();
    expect(screen.getByLabelText("Name")).toHaveAttribute("maxlength", "80");
  });

  it("points to signing in when an invite is refused as spent, at the first try too: a sign-up the browser sent twice may have made the account", async () => {
    register.mockRejectedValue(new api.ApiError("closed", 403, "signup_closed", { code: "signup_closed" }));
    renderJoin();
    await signUp();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This invite can't be used with this address");
    expect(alert).toHaveTextContent("It may be for another address, already used, or expired. If it just made your account, sign in with the password you chose. If not, ask whoever invited you for a new one.");
    expect(screen.getByRole("link", { name: "Sign in instead" })).toHaveAttribute("href", "/login?redirect_url=%2Fjoin%2Finv-1");
  });

  it("says a sign-up isn't open where there is no invite", async () => {
    register.mockRejectedValue(new api.ApiError("closed", 403, "signup_closed", { code: "signup_closed" }));
    renderJoin({ inviteToken: undefined });
    await signUp();
    expect(await screen.findByRole("alert")).toHaveTextContent("This sign-up isn't open");
    expect(screen.queryByRole("link", { name: "Sign in instead" })).toBeNull();
  });

  it("marks a refused new password on its field, and stops calling it long enough", async () => {
    register.mockRejectedValueOnce(new api.ApiError("breached", 400, "password_breached", { code: "password_breached" }));
    renderJoin();
    expect(screen.getByLabelText("Password")).not.toHaveAttribute("maxlength");
    await signUp();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Choose a different password");
    expect(screen.getByLabelText("Password")).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByText("Long enough.")).not.toBeInTheDocument();

    register.mockRejectedValueOnce(new api.ApiError("closed", 403, "signup_closed", { code: "signup_closed" }));
    await user.click(screen.getByRole("button", { name: "Create account & join" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This invite can't be used with this address");
    expect(screen.getByLabelText("Password")).not.toHaveAttribute("aria-invalid");
    expect(screen.getByText("Long enough.")).toBeInTheDocument();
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

describe("AuthScreen: a sign-in whose password turned out breached", () => {
  const login = vi.mocked(api.localLogin);
  const completeReset = vi.mocked(api.completePasswordReset);

  function renderSignIn(status: AuthScreenProps["status"] = { password_reset: true }, returnTo = "/") {
    const onSignedIn = vi.fn();
    const view = render(
      <AuthScreen
        password
        providers={[]}
        kind="signin"
        documentTitle="Sign in"
        title="Welcome back"
        subtitle="Sign in."
        submitLabel="Sign in"
        status={status}
        returnTo={returnTo}
        signInHref="/login"
        onSignedIn={onSignedIn}
      />,
    );
    return { onSignedIn, view };
  }

  async function signIn() {
    await user.type(screen.getByLabelText("Email"), "pat@example.com");
    await user.type(screen.getByLabelText("Password"), "password1234");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
  }

  it("goes straight to choosing a new password with the code it emailed, and signs in with it", async () => {
    login.mockRejectedValue(
      new api.ApiError("breached", 403, "password_breached", { code: "password_breached", ...PENDING }),
    );
    completeReset.mockResolvedValue(GRANT);
    const { onSignedIn } = renderSignIn();
    await signIn();

    const heading = await screen.findByRole("heading", { name: "Choose a new password" });
    expect(heading).toHaveFocus();
    expect(heading.parentElement).toHaveTextContent(
      "That password appears in known data breaches, so it can't sign in any more. We sent a code topat@example.comEnter it with a new password.",
    );
    expect(primaries()).toHaveLength(1);
    await user.click(screen.getByLabelText("Verification code"));
    await user.keyboard("123456");
    await user.type(screen.getByLabelText("New password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Reset password" }));

    expect(completeReset).toHaveBeenCalledWith("ch-1", "123456", PASSWORD);
    expect(onSignedIn).toHaveBeenCalledWith(GRANT);
  });

  it("goes back to sign in, the password cleared", async () => {
    login.mockRejectedValue(
      new api.ApiError("breached", 403, "password_breached", { code: "password_breached", ...PENDING }),
    );
    renderSignIn();
    await signIn();
    await user.click(await screen.findByRole("button", { name: "Back to sign in" }));
    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
    expect(screen.getByLabelText("Password")).toHaveValue("");
  });

  it("keeps the step across a reload until it goes back to sign in", async () => {
    login.mockRejectedValue(
      new api.ApiError("breached", 403, "password_breached", { code: "password_breached", ...PENDING }),
    );
    const { unmount } = renderSignIn().view;
    await signIn();
    await screen.findByRole("heading", { name: "Choose a new password" });
    unmount();

    const again = renderSignIn().view;
    expect(screen.getByRole("heading", { name: "Choose a new password" })).toBeInTheDocument();
    expect(screen.getByText("pat@example.com")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back to sign in" }));
    again.unmount();

    renderSignIn();
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
  });

  it("still says the password is breached once no more codes can be sent, naming the wait", async () => {
    login.mockRejectedValue(
      new api.ApiError("breached", 403, "password_breached", { code: "password_breached", retry_after_s: 2588 }),
    );
    renderSignIn();
    await signIn();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This password can't sign in any more");
    expect(alert).toHaveTextContent(
      "It appears in known data breaches. No more codes can be emailed to you for now, so try again in 44 minutes to choose a new one.",
    );
  });

  it("says an owner sets a new password where no code could be emailed", async () => {
    login.mockRejectedValue(new api.ApiError("breached", 403, "password_breached", { code: "password_breached" }));
    renderSignIn({});
    await signIn();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This password can't sign in any more");
    expect(alert).toHaveTextContent("Ask an owner of this Sarati to set a new password for you.");
  });

  it("links Forgot password? back to where the sign-in was going, carrying the address typed in this tab only", async () => {
    renderSignIn({ password_reset: true }, "/join/inv-1");
    const forgot = screen.getByRole("link", { name: "Forgot password?" });
    expect(forgot).toHaveAttribute("href", "/forgot-password?redirect_url=%2Fjoin%2Finv-1");
    await user.type(screen.getByLabelText("Email"), " pat@example.com ");
    forgot.addEventListener("click", (e) => e.preventDefault());
    await user.click(forgot);
    expect(offeredResetEmail()).toBe("pat@example.com");
    expect(forgot.getAttribute("href")).not.toContain("pat");
  });

  it("offers only the way back to sign in once this instance can't email a reset any more", async () => {
    login.mockRejectedValue(
      new api.ApiError("breached", 403, "password_breached", { code: "password_breached", ...PENDING }),
    );
    completeReset.mockRejectedValue(
      new api.ApiError("off", 404, "password_reset_unavailable", { code: "password_reset_unavailable" }),
    );
    renderSignIn();
    await signIn();
    await user.click(await screen.findByLabelText("Verification code"));
    await user.keyboard("123456");
    await user.type(screen.getByLabelText("New password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Reset password" }));

    expect(await screen.findByRole("heading", { name: "Password reset isn't available" })).toHaveFocus();
    expect(primaries()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Start again|Use a different email/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back to sign in" }));
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
  });

  it("signs in afresh after a reload once its reset ended because none could be emailed, forgetting that reset", async () => {
    login.mockRejectedValue(
      new api.ApiError("breached", 403, "password_breached", { code: "password_breached", ...PENDING }),
    );
    completeReset.mockRejectedValue(
      new api.ApiError("off", 404, "password_reset_unavailable", { code: "password_reset_unavailable" }),
    );
    const { unmount } = renderSignIn().view;
    await signIn();
    await user.click(await screen.findByLabelText("Verification code"));
    await user.keyboard("123456");
    await user.type(screen.getByLabelText("New password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    await screen.findByRole("heading", { name: "Password reset isn't available" });
    unmount();

    renderSignIn();
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveValue("");
    expect(window.sessionStorage.getItem("sarati.breached-reset")).toBeNull();
  });
});

describe("AuthScreen: while this Sarati can't send email", () => {
  const PAUSED_NOTICE =
    "This Sarati has sent all the email it can today, so if your code hasn't arrived, it won't. Try again in 5 hours.";
  const limitRefusal = (retryAfterS: number) =>
    new api.ApiError("paused", 503, "mail_daily_limit_reached", { code: "mail_daily_limit_reached", retry_after_s: retryAfterS });
  const stepDoors = () =>
    screen.queryAllByRole("button", { name: /^Continue with / }).map((button) => button.textContent);

  it("says on the code step that a code that hasn't arrived won't, and when to try again, offering Google and GitHub, which need no email", async () => {
    beginFlow.mockResolvedValue();
    emailPause.mockResolvedValue(LIMIT_SPENT);
    renderJoin({ providers: ["google", "github"] });
    await reachCodeStep();

    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("Email can't be sent right now");
    expect(notice).toHaveTextContent(PAUSED_NOTICE);
    expect(stepDoors()).toEqual(["Continue with Google", "Continue with GitHub"]);
    expect(primaries()).toHaveLength(1);
    expect(codeBox()).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(beginFlow).toHaveBeenCalledWith("google", { purpose: "sign_in", returnTo: "/join/inv-1", inviteToken: "inv-1" });
  });

  it("shows nothing more while email is sent, notices a pause within seconds, and takes the notice down once email is sent again", async () => {
    renderJoin({ providers: ["google"] });
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(stepDoors()).toEqual([]);

    emailPause.mockResolvedValue(LIMIT_SPENT);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByRole("alert")).toHaveTextContent(PAUSED_NOTICE);
    expect(stepDoors()).toEqual(["Continue with Google"]);

    emailPause.mockResolvedValue(null);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(stepDoors()).toEqual([]);
  });

  it("keeps a look that fails from changing what the step says", async () => {
    emailPause.mockResolvedValueOnce(LIMIT_SPENT).mockRejectedValue(new Error("Can't reach the Sarati server."));
    renderJoin();
    await reachCodeStep();
    expect(await screen.findByRole("alert")).toHaveTextContent(PAUSED_NOTICE);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByRole("alert")).toHaveTextContent("Email can't be sent right now");
  });

  it("names the wait the service gave, never more, however late in a second its answer comes", async () => {
    emailPause.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ code: "mail_unavailable", retry_after_s: 60 }), 600)),
    );
    renderJoin();
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(screen.getByRole("alert")).toHaveTextContent("Try again in 1 minute.");
  });

  it("says a sign-up was refused for it, naming the wait and the ways in on the screen that need no email", async () => {
    register.mockRejectedValue(limitRefusal(3600));
    renderJoin({ providers: ["google", "github"] });
    await signUp();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Email limit reached");
    expect(alert).toHaveTextContent("This Sarati has sent all the email it can today, so no code was sent. Try again in 60 minutes.");
    expect(alert).toHaveTextContent("Continuing with Google or GitHub above needs no email.");
    expect(alert).not.toHaveTextContent("Too many attempts");
    cleanup();

    renderJoin();
    await signUp();
    expect(await screen.findByRole("alert")).not.toHaveTextContent("needs no email");
  });

  it("says so where providers lead and email was asked for, Google still starting beside it", async () => {
    beginFlow.mockResolvedValue();
    register.mockRejectedValue(limitRefusal(3600));
    renderJoin({ providers: ["google", "github"], providersLead: true });
    await user.click(screen.getByRole("button", { name: "Continue with email" }));
    await signUp();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Email limit reached");
    expect(alert).toHaveTextContent("Continuing with Google or GitHub above needs no email.");
    await user.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(beginFlow).toHaveBeenCalledWith("google", { purpose: "sign_in", returnTo: "/join/inv-1", inviteToken: "inv-1" });
  });

  it("says a resend refused for it once, holding Resend for the wait, and still offers the providers", async () => {
    emailPause.mockResolvedValue(LIMIT_SPENT);
    resend.mockRejectedValueOnce(limitRefusal(5 * 3600));
    renderJoin({ providers: ["github"] });
    await reachCodeStep();
    await screen.findByText(PAUSED_NOTICE);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    await user.click(screen.getByRole("button", { name: "Resend code" }));

    const alerts = await screen.findAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("Email limit reached");
    expect(screen.getByText("Resend in 5 hours")).toBeInTheDocument();
    expect(stepDoors()).toEqual(["Continue with GitHub"]);
  });

  async function signInBreached(details: Record<string, unknown>) {
    vi.mocked(api.localLogin).mockRejectedValue(
      new api.ApiError("breached", 403, "password_breached", { code: "password_breached", ...details }),
    );
    render(
      <AuthScreen
        password
        providers={["google"]}
        kind="signin"
        documentTitle="Sign in"
        title="Welcome back"
        subtitle="Sign in."
        submitLabel="Sign in"
        status={{ password_reset: true }}
        returnTo="/"
        signInHref="/login"
        onSignedIn={vi.fn()}
      />,
    );
    await user.type(screen.getByLabelText("Email"), "pat@example.com");
    await user.type(screen.getByLabelText("Password"), "password1234");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
  }

  it("says on a breached password's reset that its code won't arrive once email is paused, offering no provider, which the account may not have", async () => {
    emailPause.mockResolvedValue(LIMIT_SPENT);
    await signInBreached({ ...PENDING });
    await screen.findByRole("heading", { name: "Choose a new password" });
    expect(await screen.findByRole("alert")).toHaveTextContent(PAUSED_NOTICE);
    expect(stepDoors()).toEqual([]);
  });

  it("says a breached password's new one can't be emailed for it and when to try again, promising no provider sign-in the account may not have", async () => {
    await signInBreached({ retry_after_s: 5 * 3600, mail_paused: "mail_daily_limit_reached" });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This password can't sign in any more");
    expect(alert).toHaveTextContent(
      "It appears in known data breaches. This Sarati has sent all the email it can today, so no code to choose a new one can be emailed to you. Try again in 5 hours.",
    );
    expect(alert).not.toHaveTextContent("needs no email");
    expect(stepDoors()).toEqual(["Continue with Google"]);
  });

  it("says a spent monthly limit is this month's on the code step and a breached sign-in alike, naming no time to try again", async () => {
    emailPause.mockResolvedValue({ code: "mail_monthly_limit_reached", retry_after_s: 6 * 3600 });
    renderJoin({ providers: ["google"] });
    await reachCodeStep();
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent(
      "This Sarati has sent all the email it can this month, so if your code hasn't arrived, it won't.",
    );
    expect(notice).not.toHaveTextContent(/today|Try again/);
    expect(stepDoors()).toEqual(["Continue with Google"]);
    cleanup();

    await signInBreached({ retry_after_s: 6 * 3600, mail_paused: "mail_monthly_limit_reached" });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "It appears in known data breaches. This Sarati has sent all the email it can this month, so no code to choose a new one can be emailed to you.",
    );
    expect(alert).not.toHaveTextContent(/today|Try again/);
  });

  it("asks whether email is paused only for two minutes after each send, and asks again once a new code is sent", async () => {
    renderJoin();
    await reachCodeStep();
    await act(() => vi.advanceTimersByTimeAsync(EMAIL_PAUSE_WATCH_MS + 5_000));
    const watched = emailPause.mock.calls.length;
    expect(watched).toBeGreaterThanOrEqual(EMAIL_PAUSE_WATCH_MS / EMAIL_PAUSE_LOOK_MS);
    expect(watched).toBeLessThanOrEqual(EMAIL_PAUSE_WATCH_MS / EMAIL_PAUSE_LOOK_MS + 2);

    emailPause.mockResolvedValue({ code: "mail_unavailable", retry_after_s: 60 });
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(emailPause).toHaveBeenCalledTimes(watched);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    resend.mockResolvedValueOnce({ ...PENDING, challenge_id: "ch-2" });
    await user.click(screen.getByRole("button", { name: "Resend code" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This Sarati can't send email through its provider, so if your code hasn't arrived, it won't. Try again in 1 minute.",
    );
    expect(emailPause.mock.calls.length).toBeGreaterThan(watched);
  });

  it("keeps watching after a reload within two minutes of the send, and not after", async () => {
    renderJoin();
    await reachCodeStep();
    cleanup();

    emailPause.mockResolvedValue(LIMIT_SPENT);
    renderJoin();
    expect(await screen.findByRole("alert")).toHaveTextContent(PAUSED_NOTICE);
    cleanup();

    emailPause.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(EMAIL_PAUSE_WATCH_MS));
    renderJoin();
    await act(() => vi.advanceTimersByTimeAsync(EMAIL_PAUSE_LOOK_MS));
    expect(screen.getByRole("heading", { name: "Check your email" })).toBeInTheDocument();
    expect(emailPause).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps a pause it saw after a send on show until the pause ends, without asking again", async () => {
    const ends = Date.now() + 300_000;
    emailPause.mockImplementation(() =>
      Promise.resolve({ code: "mail_daily_limit_reached", retry_after_s: Math.ceil((ends - Date.now()) / 1000) }),
    );
    renderJoin();
    await reachCodeStep();
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again in 5 minutes.");
    await act(() => vi.advanceTimersByTimeAsync(EMAIL_PAUSE_WATCH_MS + 5_000));
    const asked = emailPause.mock.calls.length;
    expect(screen.getByRole("alert")).toHaveTextContent("Try again in 3 minutes.");
    await act(() => vi.advanceTimersByTimeAsync(300_000 - EMAIL_PAUSE_WATCH_MS));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(emailPause).toHaveBeenCalledTimes(asked);
  });
});

describe("AuthScreen: an account with two-step verification on", () => {
  const login = vi.mocked(api.localLogin);
  const completeReset = vi.mocked(api.completePasswordReset);
  const completeStep = vi.mocked(api.completeSecondFactor);
  const resume = vi.mocked(session.resumeSession);
  const STEP: api.SecondFactorRequired = { second_factor_required: true, second_factor_token: "sf-1", expires_in: 300, expires_at: "" };

  function renderSignIn() {
    const onSignedIn = vi.fn();
    const view = render(
      <AuthScreen
        password
        providers={[]}
        kind="signin"
        documentTitle="Sign in"
        title="Welcome back"
        subtitle="Sign in."
        submitLabel="Sign in"
        status={{ password_reset: true }}
        returnTo="/"
        signInHref="/login"
        onSignedIn={onSignedIn}
      />,
    );
    return { onSignedIn, view };
  }

  async function signIn() {
    await user.type(screen.getByLabelText("Email"), "pat@example.com");
    await user.type(screen.getByLabelText("Password"), "password1234");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
  }

  beforeEach(() => {
    completeStep.mockReset();
    resume.mockReset().mockResolvedValue("none");
  });

  it("asks for the app's code after the password, keeping the password nowhere, and signs in with it", async () => {
    login.mockResolvedValue(STEP);
    completeStep.mockResolvedValue(GRANT);
    const { onSignedIn } = renderSignIn();
    await signIn();

    const heading = await screen.findByRole("heading", { name: "Two-step verification" });
    expect(heading).toHaveFocus();
    expect(primaries()).toHaveLength(1);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain("password1234");
    expect(onSignedIn).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText("Authenticator code"));
    await user.paste("123456");

    expect(completeStep).toHaveBeenCalledWith("sf-1", { totp: "123456" });
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(GRANT));
  });

  it("goes back to sign in with the address kept and the password cleared, the step forgotten", async () => {
    login.mockResolvedValue(STEP);
    const { view } = renderSignIn();
    await signIn();
    await user.click(await screen.findByRole("button", { name: "Back to sign in" }));

    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
    expect(screen.getByLabelText("Email")).toHaveFocus();
    expect(screen.getByLabelText("Password")).toHaveValue("");
    view.unmount();
    renderSignIn();
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
  });

  it("goes back after a reload to the heading where providers lead, then to Email once the form is asked for", async () => {
    keepSecondFactorStep(STEP, "password");
    renderJoin({ providers: ["google", "github"], providersLead: true });
    await user.click(await screen.findByRole("button", { name: "Back to sign in" }));

    expect(screen.getByRole("heading", { name: "Join Acme" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Continue with email" }));
    expect(screen.getByLabelText("Email")).toHaveFocus();
  });

  it("takes the step up again after a reload, first looking for a session a code already opened", async () => {
    login.mockResolvedValue(STEP);
    const { view } = renderSignIn();
    await signIn();
    await screen.findByRole("heading", { name: "Two-step verification" });
    view.unmount();

    resume.mockResolvedValue("held");
    const { onSignedIn } = renderSignIn();
    expect(screen.getByRole("status")).toHaveTextContent("Checking your sign-in...");
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(null));
    expect(completeStep).not.toHaveBeenCalled();
  });

  it("asks for the code after a breached password's reset sets the new one", async () => {
    login.mockRejectedValue(new api.ApiError("breached", 403, "password_breached", { code: "password_breached", ...PENDING }));
    completeReset.mockResolvedValue(STEP);
    renderSignIn();
    await signIn();
    await screen.findByRole("heading", { name: "Choose a new password" });
    await user.click(screen.getByLabelText("Verification code"));
    await user.keyboard("123456");
    await user.type(screen.getByLabelText("New password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Reset password" }));

    expect(await screen.findByRole("heading", { name: "Two-step verification" })).toBeInTheDocument();
    expect(screen.getByText(/^Your new password is set\./)).toBeInTheDocument();
    expect(window.sessionStorage.getItem("sarati.breached-reset")).toBeNull();
  });

  it("asks for the code where a sign-up's emailed code opens an account that has it on", async () => {
    verify.mockResolvedValue(STEP);
    const { onSignedIn } = renderJoin();
    await reachCodeStep();
    await user.click(codeBox());
    await user.keyboard("123456");

    expect(await screen.findByRole("heading", { name: "Two-step verification" })).toBeInTheDocument();
    expect(onSignedIn).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem("sarati.sign-up-code")).toBeNull();
  });
});

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ApiError, LeftMeanwhile } from "@/api/client";
import { AUTH_ERROR_COPY, authErrorOf, codeRefusalOf, emailPauseNotice, isEmailPauseCode, waitText } from "@/lib/authErrors";

const SERVICE_CODES = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../service/src/auth/local/auth-error-codes.ts",
);

/** The codes the service's password door answers with, as `AUTH_ERROR_CODES` lists them. */
function serviceCodes(): string[] {
  const list = /AUTH_ERROR_CODES = \[([^\]]*)\]/.exec(readFileSync(SERVICE_CODES, "utf8"))?.[1] ?? "";
  return [...list.matchAll(/'([a-z_]+)'/g)].map(([, code]) => code!);
}

describe("authErrors", () => {
  it("explains every code the service's password door answers with, and no other", () => {
    const codes = serviceCodes();
    expect(codes.length).toBeGreaterThan(5);
    expect(Object.keys(AUTH_ERROR_COPY).sort()).toEqual([...codes].sort());
    for (const code of codes) {
      const copy = authErrorOf(new ApiError("service words", 400, code, { code }));
      expect(copy.title, code).not.toBe("");
      expect(copy.body, code).not.toBe("");
    }
  });

  it("counts the tries left, and sends the last wrong try back to start again", () => {
    expect(authErrorOf(new ApiError("x", 400, "code_invalid", { attempts_left: 3 }))).toEqual({
      title: "That code isn't right",
      body: "3 tries left.",
      action: "none",
    });
    expect(authErrorOf(new ApiError("x", 400, "code_invalid", { attempts_left: 1 })).body).toBe("1 try left.");
    expect(authErrorOf(new ApiError("x", 400, "code_invalid", { attempts_left: 0, retry_after_s: 600 }))).toEqual({
      title: "That code isn't right",
      body: "That was the last try for this sign-up.",
      action: "start_over",
    });
  });

  it("names a sign-in's last try, and asks for another try where no count of tries is given", () => {
    expect(authErrorOf(new ApiError("x", 400, "code_invalid", { attempts_left: 0 }), undefined, "sign-in").body).toBe(
      "That was the last try for this sign-in.",
    );
    expect(authErrorOf(new ApiError("x", 400, "code_invalid", { code: "code_invalid" }))).toEqual({
      title: "That code isn't right",
      body: "Check it, or use the newest code, and try again.",
      action: "none",
    });
  });

  it("never sends a dialog's last wrong code to start again, where there is nothing to start", () => {
    expect(codeRefusalOf(new ApiError("x", 400, "code_invalid", { attempts_left: 0 }))).toEqual({
      title: "That code isn't right",
      body: "That was the last try for now.",
      action: "none",
    });
    expect(codeRefusalOf(new ApiError("x", 400, "code_invalid", { attempts_left: 2 })).body).toBe("2 tries left.");
    expect(codeRefusalOf(new ApiError("x", 429, "two_step_paused", { retry_after_s: 900 })).body).toBe(
      "Two-step verification is paused for this account, and resetting your password won't end that. Try again in 15 minutes.",
    );
    expect(codeRefusalOf(new ApiError("x", 429, "confirm_paused", { retry_after_s: 900 }))).toEqual({
      title: "Confirming it's you is paused",
      body: "Too many wrong tries, so this device can't confirm it's you for 15 minutes. Your other devices still can.",
      action: "none",
    });
  });

  it("names the provider whose devices share a pause, by its name and never its address, and promises no other device", () => {
    const body = (issuer: string) => authErrorOf(new ApiError("x", 429, "confirm_paused", { retry_after_s: 900, issuer })).body;
    expect(body("https://accounts.google.com")).toBe(
      "Too many wrong passwords on devices signed in with Google, so your password can't confirm it's you on them for 15 minutes. Other ways to confirm it's you still work.",
    );
    expect(body("https://github.com")).toContain("signed in with GitHub, so");
    expect(body("https://login.acme.example")).toContain("signed in with single sign-on, so");
  });

  it("says what each two-step refusal means and where to go from it", () => {
    const copy = (code: string, status: number) => authErrorOf(new ApiError("x", status, code, { code }));
    expect(copy("second_factor_expired", 400)).toMatchObject({ title: "This sign-in has expired", action: "start_over" });
    expect(copy("two_step_paused", 429).body).toMatch(/won't end that\. Try again later\.$/);
    expect(copy("confirm_paused", 429).body).toContain("this device can't confirm it's you for now.");
    expect(copy("authenticator_unreadable", 409).body).toContain("Use one of your backup codes");
    expect(copy("two_step_unavailable", 503).body).toContain("FERNET_KEY");
    expect(copy("reverify_with_second_factor", 409).body).toContain("a code from your authenticator app or a backup code");
  });

  it("says when to come back from the wait the service gives, and starts over when it gives none", () => {
    expect(authErrorOf(new ApiError("x", 429, "too_many_codes", { retry_after_s: 2940 })).body).toBe(
      "No more codes can be sent for now. Try again in 49 minutes.",
    );
    expect(authErrorOf(new ApiError("x", 429, "too_many_codes", {})).action).toBe("start_over");
    expect(authErrorOf(new ApiError("x", 429, "too_many_codes", { retry_after_s: 2940 }, 2940), 61).body).toBe(
      "No more codes can be sent for now. Try again in 2 minutes.",
    );
    expect(authErrorOf(new ApiError("x", 400, "code_expired", {}))).toMatchObject({ action: "resend" });
    expect(authErrorOf(new ApiError("x", 400, "code_expired", { retry_after_s: 2400 }))).toEqual({
      title: "This code has expired",
      body: "No new code can be sent for now. Try again in 40 minutes.",
      action: "none",
    });
    expect(authErrorOf(new ApiError("x", 429, "resend_too_soon", { retry_after_s: 12 })).body).toBe(
      "Wait 12 seconds before asking for another.",
    );
    expect([waitText(1), waitText(59), waitText(61), waitText(3 * 3600 + 1)]).toEqual([
      "1 second",
      "59 seconds",
      "2 minutes",
      "4 hours",
    ]);
  });

  it("names whose daily invites are spent, the organization's or its invite chain's", () => {
    const org = authErrorOf(new ApiError("x", 429, "invite_limit", { limit: "organization", retry_after_s: 7200 }));
    expect(org.body).toBe(
      "This organization has made as many invites as it can today. Try again in 2 hours, or share an invite link you already made.",
    );
    const chain = authErrorOf(new ApiError("x", 429, "invite_limit", { limit: "invite_chain", retry_after_s: 60 }));
    expect(chain.body).toBe(
      "You and the people who share your invite chain have made as many invites as you can today, across your organizations. Try again in 1 minute, or share an invite link you already made.",
    );
  });

  it("has its own words for a rate limit with no code, an unreachable server and anything else", () => {
    expect(authErrorOf(new ApiError("Rate limit exceeded.", 429))).toEqual({
      title: "Too many attempts",
      body: "Wait a minute, then try again.",
      action: "none",
    });
    expect(authErrorOf(new ApiError("Rate limit exceeded.", 429, undefined, {}, 42)).body).toBe(
      "Try again in 42 seconds.",
    );
    expect(authErrorOf(new LeftMeanwhile("This browser signed out before Sarati answered", "Sign in to check."))).toEqual({
      title: "This browser signed out before Sarati answered",
      body: "This may have gone through. Sign in to check.",
      action: "none",
    });
    expect(authErrorOf(new Error("Can't reach the Sarati server."))).toEqual({
      title: "Can't reach your instance",
      body: "Check your connection, then try again.",
      action: "none",
    });
    expect(authErrorOf(new ApiError("Something specific", 500))).toEqual({
      title: "Something went wrong",
      body: "Something specific",
      action: "none",
    });
  });

  it("says a code wasn't sent because this Sarati's email is paused, why, and when to try again — never too many attempts", () => {
    const daily = new ApiError("x", 503, "mail_daily_limit_reached", { code: "mail_daily_limit_reached", retry_after_s: 5 * 3600 - 30 });
    expect(authErrorOf(daily)).toEqual({
      title: "Email limit reached",
      body: "This Sarati has sent all the email it can today, so no code was sent. Try again in 5 hours.",
      action: "none",
    });
    expect(authErrorOf(new ApiError("x", 503, "mail_daily_limit_reached", { code: "mail_daily_limit_reached" })).body).toBe(
      "This Sarati has sent all the email it can today, so no code was sent. Try again tomorrow.",
    );
    const down = new ApiError("x", 503, "mail_unavailable", { code: "mail_unavailable", retry_after_s: 58 });
    expect(authErrorOf(down)).toEqual({
      title: "Email isn't working right now",
      body: "This Sarati can't send email through its provider, so no code was sent. Try again in 58 seconds.",
      action: "none",
    });
    expect(authErrorOf(new ApiError("x", 503, "mail_unavailable", { code: "mail_unavailable" })).body).toBe(
      "This Sarati can't send email through its provider, so no code was sent. Try again in a few minutes.",
    );
  });

  it("says a spent monthly limit is this month's and names no time to try again, as its provider gives none", () => {
    const monthly = new ApiError("x", 503, "mail_monthly_limit_reached", {
      code: "mail_monthly_limit_reached",
      retry_after_s: 6 * 3600,
    });
    expect(authErrorOf(monthly)).toEqual({
      title: "Email limit reached",
      body: "This Sarati has sent all the email it can this month, so no code was sent.",
      action: "none",
    });
    expect(emailPauseNotice("mail_monthly_limit_reached", 6 * 3600).body).toBe(
      "This Sarati has sent all the email it can this month, so if your code hasn't arrived, it won't.",
    );
    expect(authErrorOf(new ApiError("x", 503, "mail_monthly_limit_reached", { code: "mail_monthly_limit_reached" })).body).not.toMatch(
      /today|tomorrow|Try again/,
    );
  });

  it("tells a code step that a code that hasn't arrived won't while email is paused, and knows only the pause codes", () => {
    expect(emailPauseNotice("mail_daily_limit_reached", 3 * 3600)).toEqual({
      title: "Email can't be sent right now",
      body: "This Sarati has sent all the email it can today, so if your code hasn't arrived, it won't. Try again in 3 hours.",
      action: "none",
    });
    expect(emailPauseNotice("mail_unavailable", 60).body).toBe(
      "This Sarati can't send email through its provider, so if your code hasn't arrived, it won't. Try again in 1 minute.",
    );
    expect(
      ["mail_daily_limit_reached", "mail_monthly_limit_reached", "mail_unavailable", "mail_limit_reached", "too_many_codes", "toString", undefined].map(
        isEmailPauseCode,
      ),
    ).toEqual([true, true, true, false, false, false, false]);
  });
});

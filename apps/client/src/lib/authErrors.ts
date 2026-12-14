import { ApiError, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@/api/client";

/** What the screen offers to do about an error, beside its message. */
export type AuthErrorAction = "resend" | "start_over" | "sign_in" | "none";

/** An error as the sign-in screens show it. */
export interface AuthErrorCopy {
  title: string;
  body: string;
  action: AuthErrorAction;
}

type Details = Record<string, unknown>;

/** What a code was sent for, as its errors name it. */
export type CodeSubject = "sign-up" | "reset" | "email change";

/** The codes that refuse a new password itself, so the screen shows them on its field. */
export const NEW_PASSWORD_CODES: ReadonlySet<string> = new Set(["password_too_short", "password_too_long", "password_breached"]);

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A wait in seconds as a person reads it: seconds under a minute, minutes under two hours, else hours. */
export function waitText(seconds: number): string {
  if (seconds < 60) return count(Math.max(1, Math.ceil(seconds)), "second", "seconds");
  if (seconds < 2 * 3600) return count(Math.ceil(seconds / 60), "minute", "minutes");
  return count(Math.ceil(seconds / 3600), "hour", "hours");
}

const detailsOf = (err: ApiError): Details => (err.body && typeof err.body === "object" ? (err.body as Details) : {});

const secondsIn = (details: Details): number | null =>
  typeof details.retry_after_s === "number" ? details.retry_after_s : null;

const SET_PASSWORD = "set a password for you with sarati-set-password";

/** What to ask an owner of this Sarati for where no reset can be emailed: password sign-in turned on, a password, or both. */
export function ownerAsk(passwordsOn: boolean, hasPassword: boolean): string {
  if (passwordsOn) return SET_PASSWORD;
  return hasPassword ? "turn on password sign-in" : `turn on password sign-in and ${SET_PASSWORD}`;
}

/** Whether an invite's refusal says this address may still make an account of its own here (`own_account`). */
export const ownAccountOf = (err: unknown): boolean => err instanceof ApiError && detailsOf(err).own_account === true;

/** The wait in seconds a refusal names, in its `Retry-After` or its body, if it names one. */
export const retryAfterOf = (err: unknown): number | null =>
  err instanceof ApiError ? (err.retryAfterS ?? secondsIn(detailsOf(err))) : null;

/** The copy for every code the service's password door answers with (`AUTH_ERROR_CODES` in auth/local/auth-error-codes.ts), given the seconds it says to wait, if it names any, and what its code was sent for. */
export const AUTH_ERROR_COPY: Record<string, (details: Details, wait: number | null, subject: CodeSubject) => AuthErrorCopy> = {
  local_auth_disabled: () => ({
    title: "Passwords are off here",
    body: "This instance signs in through its identity provider.",
    action: "none",
  }),
  signup_closed: () => ({
    title: "This sign-up isn't open",
    body: "Accounts here are made through an invite. Ask an owner for a fresh invite link — an invite works once, for the address it was sent to.",
    action: "none",
  }),
  invite_email_mismatch: () => ({
    title: "This invite is for someone else",
    body: "It was sent to a different email address. Sign in with the account it was sent to, or ask for an invite to yours.",
    action: "none",
  }),
  email_invalid: () => ({
    title: "Check your email address",
    body: "Enter an address mail can be delivered to, like name@example.com.",
    action: "none",
  }),
  password_too_short: () => ({
    title: "Use a longer password",
    body: `Use at least ${MIN_PASSWORD_LENGTH} characters — length matters more than symbols.`,
    action: "none",
  }),
  password_too_long: () => ({
    title: "Use a shorter password",
    body: `Use at most ${MAX_PASSWORD_LENGTH} characters.`,
    action: "none",
  }),
  email_taken: () => ({
    title: "You already have an account",
    body: "An account with this email address already exists. Sign in to it instead.",
    action: "sign_in",
  }),
  invalid_credentials: () => ({
    title: "Couldn't sign you in",
    body: "That email and password don't match an account, or password sign-in is paused after too many tries.",
    action: "none",
  }),
  password_breached: () => ({
    title: "Choose a different password",
    body: "That password appears in known data breaches, so anyone could guess it. Pick one you don't use anywhere else.",
    action: "none",
  }),
  password_reset_unavailable: () => ({
    title: "Password reset isn't available",
    body: "This instance can't email you a code. Ask an owner of this Sarati to set a new password for you.",
    action: "none",
  }),
  current_password_required: () => ({
    title: "Enter your current password",
    body: "This account has a password, so changing it takes the current one.",
    action: "none",
  }),
  current_password_invalid: () => ({
    title: "Couldn't confirm your password",
    body: "That isn't your current password, or password checks are paused for an hour after too many wrong tries.",
    action: "none",
  }),
  password_follows_provider: () => ({
    title: "Your password lives at your identity provider",
    body: "This account signs in through your organization's identity provider, so it can't have a password here.",
    action: "none",
  }),
  email_domain_not_allowed: () => ({
    title: "Use an address at an allowed domain",
    body: "Sign-up here is open to some email domains only. Use your work address, or ask an owner for an invite.",
    action: "none",
  }),
  email_not_allowed: () => ({
    title: "Use an email address you'll keep",
    body: "Throwaway email addresses can't sign up here. Use your own address instead.",
    action: "none",
  }),
  bot_check_failed: () => ({
    title: "Complete the check and try again",
    body: "We couldn't confirm you're a person. The check below has reset, so give it a moment, then try again.",
    action: "none",
  }),
  bot_check_unavailable: (_, wait) => ({
    title: "The check isn't working right now",
    body: `We can't confirm you're a person at the moment, so nothing was sent. Try again ${wait === null ? "in a few minutes" : `in ${waitText(wait)}`}.`,
    action: "none",
  }),
  invite_limit: (details, wait) => ({
    title: "Daily invite limit reached",
    body: `${details.limit === "invite_chain" ? "You and the people who share your invite chain have made as many invites as you can today, across your organizations." : "This organization has made as many invites as it can today."} Try again ${wait === null ? "tomorrow" : `in ${waitText(wait)}`}, or share an invite link you already made.`,
    action: "none",
  }),
  code_invalid: (details, _, subject) => {
    const left = typeof details.attempts_left === "number" ? details.attempts_left : 0;
    return left > 0
      ? { title: "That code isn't right", body: `${count(left, "try", "tries")} left.`, action: "none" }
      : { title: "That code isn't right", body: `That was the last try for this ${subject}.`, action: "start_over" };
  },
  code_expired: (_, wait) =>
    wait === null
      ? { title: "This code has expired", body: "Send a new code to your email, or start again.", action: "resend" }
      : {
          title: "This code has expired",
          body: `No new code can be sent for now. Try again in ${waitText(wait)}.`,
          action: "none",
        },
  resend_too_soon: (_, wait) => ({
    title: "A code was just sent",
    body: `Wait ${waitText(wait ?? 30)} before asking for another.`,
    action: "none",
  }),
  too_many_codes: (_, wait, subject) =>
    wait === null
      ? {
          title: `No more codes for this ${subject}`,
          body: "Use the last code we sent, or start again for a new one.",
          action: "start_over",
        }
      : {
          title: "Too many codes",
          body: `No more codes can be sent for now. Try again in ${waitText(wait)}.`,
          action: "none",
        },
};

/** How the sign-in screens show `err`: its code's copy, a rate limit, a network failure, or the service's own words; `waitNow` is what is left of the wait it named, for a screen that counts it down, and `subject` what its code was sent for. */
export function authErrorOf(err: unknown, waitNow?: number, subject: CodeSubject = "sign-up"): AuthErrorCopy {
  if (!(err instanceof ApiError)) {
    return { title: "Can't reach your instance", body: "Check your connection, then try again.", action: "none" };
  }
  const named = retryAfterOf(err);
  const wait = named === null ? null : (waitNow ?? named);
  const known = err.code && Object.hasOwn(AUTH_ERROR_COPY, err.code) ? AUTH_ERROR_COPY[err.code] : undefined;
  if (known) return known(detailsOf(err), wait, subject);
  if (err.status === 429) {
    return {
      title: "Too many attempts",
      body: wait === null ? "Wait a minute, then try again." : `Try again in ${waitText(wait)}.`,
      action: "none",
    };
  }
  return { title: "Something went wrong", body: err.message, action: "none" };
}

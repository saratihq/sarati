import { ApiError, MIN_PASSWORD_LENGTH } from "@/api/client";

/** What the screen offers to do about an error, beside its message. */
export type AuthErrorAction = "resend" | "start_over" | "sign_in" | "none";

/** An error as the sign-in screens show it. */
export interface AuthErrorCopy {
  title: string;
  body: string;
  action: AuthErrorAction;
}

type Details = Record<string, unknown>;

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

/** The wait in seconds a refusal names, in its `Retry-After` or its body, if it names one. */
export const retryAfterOf = (err: unknown): number | null =>
  err instanceof ApiError ? (err.retryAfterS ?? secondsIn(detailsOf(err))) : null;

/** The copy for every code the service's password door answers with (`AUTH_ERROR_CODES` in auth/local/auth-error-codes.ts), given the seconds it says to wait, if it names any. */
export const AUTH_ERROR_COPY: Record<string, (details: Details, wait: number | null) => AuthErrorCopy> = {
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
  email_taken: () => ({
    title: "You already have an account",
    body: "An account with this email address already exists. Sign in to it instead.",
    action: "sign_in",
  }),
  invalid_credentials: () => ({
    title: "Couldn't sign you in",
    body: "That email and password don't match an account.",
    action: "none",
  }),
  code_invalid: (details) => {
    const left = typeof details.attempts_left === "number" ? details.attempts_left : 0;
    return left > 0
      ? { title: "That code isn't right", body: `${count(left, "try", "tries")} left.`, action: "none" }
      : { title: "That code isn't right", body: "That was the last try for this sign-up.", action: "start_over" };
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
  too_many_codes: (_, wait) =>
    wait === null
      ? {
          title: "No more codes for this sign-up",
          body: "Use the last code we sent, or start again for a new one.",
          action: "start_over",
        }
      : {
          title: "Too many codes",
          body: `No more codes can be sent for now. Try again in ${waitText(wait)}.`,
          action: "none",
        },
};

/** How the sign-in screens show `err`: its code's copy, a rate limit, a network failure, or the service's own words; `waitNow` is what is left of the wait it named, for a screen that counts it down. */
export function authErrorOf(err: unknown, waitNow?: number): AuthErrorCopy {
  if (!(err instanceof ApiError)) {
    return { title: "Can't reach your instance", body: "Check your connection, then try again.", action: "none" };
  }
  const named = retryAfterOf(err);
  const wait = named === null ? null : (waitNow ?? named);
  const known = err.code ? AUTH_ERROR_COPY[err.code] : undefined;
  if (known) return known(detailsOf(err), wait);
  if (err.status === 429) {
    return {
      title: "Too many attempts",
      body: wait === null ? "Wait a minute, then try again." : `Try again in ${waitText(wait)}.`,
      action: "none",
    };
  }
  return { title: "Something went wrong", body: err.message, action: "none" };
}

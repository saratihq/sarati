import type { LocalAuthStatus, MeResponse } from "@/api/client";

const RESET_EMAIL_KEY = "sarati.reset-email";

/** Where `/forgot-password` keeps the reset this tab is waiting on. */
export const RESET_KEY = "sarati.password-reset";

/** Where a sign-in refused for a breached password keeps the reset it was sent. */
export const BREACHED_RESET_KEY = "sarati.breached-reset";

/** `/forgot-password`, coming back to `returnTo` once the reset signs in. */
export function resetHrefFor(returnTo: string): string {
  return returnTo === "/" ? "/forgot-password" : `/forgot-password?redirect_url=${encodeURIComponent(returnTo)}`;
}

/** Whether a reset can be emailed to the account `me`: this instance emails resets, and its address is confirmed, the only kind one is sent to. */
export const canEmailReset = (status: LocalAuthStatus, me: MeResponse): boolean => status.password_reset && me.email_verified;

/** Offer `email` to the next `/forgot-password` this tab opens, which takes it once, kept in this tab and never in the address bar; an empty one withdraws any offer. */
export function offerResetEmail(email: string): void {
  const address = email.trim();
  if (address) window.sessionStorage.setItem(RESET_EMAIL_KEY, address);
  else window.sessionStorage.removeItem(RESET_EMAIL_KEY);
}

/** The address offered by {@link offerResetEmail}, or "" when none is. */
export function offeredResetEmail(): string {
  if (typeof window === "undefined") return "";
  return window.sessionStorage.getItem(RESET_EMAIL_KEY) ?? "";
}

/** Forget the address this tab offered a reset and the resets it is waiting on, so the next account on this browser sees none. */
export function forgetResets(): void {
  window.sessionStorage.removeItem(RESET_EMAIL_KEY);
  window.sessionStorage.removeItem(RESET_KEY);
  window.sessionStorage.removeItem(BREACHED_RESET_KEY);
}

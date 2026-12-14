import { ApiError } from "@/api/client";
import { authErrorOf, type AuthErrorCopy } from "@/lib/authErrors";

/** The copy for every code Settings → Profile's service answers with (`profile.service.ts`), and for the sign-in screens' codes it words for an address change. */
export const PROFILE_ERROR_COPY: Record<string, AuthErrorCopy> = {
  name_required: {
    title: "Enter a name",
    body: "Your name can't be blank.",
    action: "none",
  },
  email_unchanged: {
    title: "That's already your email",
    body: "Enter the new address you want to sign in with.",
    action: "none",
  },
  email_follows_provider: {
    title: "Your identity provider sets your email",
    body: "You sign in through your organization's identity provider, which sets your email each time you sign in. Change it there.",
    action: "none",
  },
  email_change_unavailable: {
    title: "This Sarati can't send email",
    body: "Changing your email needs it to. Ask whoever runs this Sarati to set up email.",
    action: "none",
  },
  email_taken: {
    title: "Another account uses that email",
    body: "Use a different address for this account.",
    action: "start_over",
  },
  email_domain_not_allowed: {
    title: "Use an address at an allowed domain",
    body: "This Sarati takes addresses at some email domains only. Use your work address.",
    action: "none",
  },
  email_not_allowed: {
    title: "Use an email address you'll keep",
    body: "Throwaway email addresses can't be used here. Use your own address instead.",
    action: "none",
  },
  account_deleted: {
    title: "This account was deleted",
    body: "Sign in with another account.",
    action: "none",
  },
};

/** Settings → Profile's own copy for `err`, if it has one. */
export const profileCopyOf = (err: unknown): AuthErrorCopy | undefined =>
  err instanceof ApiError && err.code && Object.hasOwn(PROFILE_ERROR_COPY, err.code) ? PROFILE_ERROR_COPY[err.code] : undefined;

/** How Settings → Profile shows `err`: its own copy, else the sign-in screens', naming an email change. */
export const profileErrorOf = (err: unknown): AuthErrorCopy => profileCopyOf(err) ?? authErrorOf(err, undefined, "email change");

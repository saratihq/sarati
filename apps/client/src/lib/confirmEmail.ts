import { ApiError } from "@/api/client";
import { resumeHref } from "@/lib/resumeFlag";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";

/** The flag Settings → Profile opens with to confirm the account's own email. */
export const CONFIRM_EMAIL_FLAG = "confirm_email";

/** The invite Settings → Profile goes back to once the email is confirmed. */
export const CONFIRM_INVITE_PARAM = "invite";

/** Settings → Profile, opening Confirm for the account's own email, and going back to `invite` once it is confirmed. */
export const confirmEmailHref = (invite?: string): string =>
  resumeHref(SETTINGS_PAGE.profile, CONFIRM_EMAIL_FLAG, invite ? { [CONFIRM_INVITE_PARAM]: invite } : {});

/** An invite page, by its token. */
export const invitePage = (token: string): string => `/join/${encodeURIComponent(token)}`;

/** Whether `err` refuses an invite until the account confirms its email, and whether this Sarati could send the code that confirms it. */
export function needsConfirmedEmail(err: unknown): { mailOn: boolean } | null {
  if (!(err instanceof ApiError) || err.code !== "invite_needs_confirmed_email") return null;
  const body = err.body && typeof err.body === "object" ? (err.body as { email_delivery?: unknown }) : {};
  return { mailOn: body.email_delivery === true };
}

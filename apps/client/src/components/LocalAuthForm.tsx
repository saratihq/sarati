"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import * as api from "@/api/client";
import type { BotCheckHandle } from "@/components/BotCheck";
import { lengthBlocker, PasswordField } from "@/components/PasswordField";
import { Button } from "@/components/ui/button";
import {
  authErrorOf,
  isEmailPauseCode,
  NEW_PASSWORD_CODES,
  ownAccountOf,
  pausedBecause,
  retryAfterOf,
  waitText,
  type AuthErrorCopy,
} from "@/lib/authErrors";
import { offerResetEmail } from "@/lib/resetEmail";

const INPUT_STYLE = {
  background: "var(--orchestr-accent-tint)",
  border: "1px solid var(--orchestr-line)",
  color: "var(--orchestr-ink)",
} as const;
const LABEL_STYLE = { color: "var(--orchestr-ink-muted)" } as const;
const ERROR_ID = "local-auth-error";
/** What a button says while the bot check it needs is still running. */
export const BOT_CHECK_WAIT = "Waiting for the check that you're a person";
/** What a button says once the bot check it needs couldn't finish. */
export const BOT_CHECK_RETRY = "Try the check that you're a person again";
/** Styles a button that waits on the bot check without leaving the tab order, so focus stays on it. */
export const WAITING_BUTTON = "data-[waiting]:cursor-default data-[waiting]:opacity-50";
// The invite's own refusals, which an instance open to sign-up lets a person step past.
const INVITE_REFUSALS: ReadonlySet<string> = new Set(["invite_email_mismatch", "signup_closed"]);
// On an instance open to sign-up a password sign-up is closed only by its invite.
const inviteUnusable = (ownAccount: boolean): AuthErrorCopy => ({
  title: "This invite can't be used with this address",
  body: `It may be for another address, already used, or expired. ${ownAccount ? "You can still make an account of your own." : "Ask whoever invited you for a new one."}`,
  action: "none",
});
// The browser itself sends a sign-up again when its connection drops, so the only answer heard may refuse the invite that just made the account.
const INVITE_SPENT: AuthErrorCopy = {
  title: "This invite can't be used with this address",
  body: "It may be for another address, already used, or expired. If it just made your account, sign in with the password you chose. If not, ask whoever invited you for a new one.",
  action: "sign_in",
};

/** Why `check` holds a button back, or null once it passed or where there is none. */
export function botCheckBlocker(check: BotCheckHandle | undefined): string | null {
  if (!check?.required || check.token) return null;
  return check.failed ? BOT_CHECK_RETRY : BOT_CHECK_WAIT;
}

/** What the form holds; its owner keeps it, so a step away and back finds it as it was. */
export interface AuthFields {
  name: string;
  email: string;
  password: string;
}

export const NO_FIELDS: AuthFields = { name: "", email: "", password: "" };

export interface LocalAuthFormProps {
  /** `register` creates the account (first-run or invite); `signin` authenticates an existing one. */
  kind: "signin" | "register";
  fields: AuthFields;
  onFieldsChange: (fields: AuthFields) => void;
  /** Register against this org invite; omit for the instance's first account. */
  inviteToken?: string;
  submitLabel: string;
  /** Where "Sign in instead" goes when the address already has an account. */
  signInHref: string;
  /** Runs after the session is stored — navigate from here. */
  onSignedIn: (grant: api.LocalSessionGrant) => void | Promise<void>;
  /** Runs when the account has two-step on, so its sign-in waits for a second factor. */
  onSecondFactor: (step: api.SecondFactorRequired) => void;
  /** Runs when the sign-up waits for the code emailed to `email`. */
  onPending: (pending: api.PendingSignUp, email: string) => void;
  /** Where "Forgot password?" goes, beside a sign-in's password; omitted where no reset can be emailed. */
  resetHref?: string;
  /** Runs when a sign-in's password turned out breached and a reset code was emailed to `email`. */
  onBreached?: (pending: api.PendingSignUp, email: string) => void;
  /** The bot check a sign-up passes, rendered above its button. */
  botCheck?: BotCheckHandle & { widget: React.ReactNode };
  /** Where "Continue without the invite" goes when the invite refuses this address; omitted where sign-up takes an invite. */
  withoutInviteHref?: string;
  /** What a refusal says while this Sarati's email is paused about the ways in on this screen that need no email; omitted where there are none. */
  otherWaysHint?: string;
}

/** The pause a refusal says this Sarati's email is under — its own code, or a breached sign-in's `mail_paused` — if it names one. */
const emailPauseOf = (err: unknown): api.EmailPause["code"] | null => {
  if (!(err instanceof api.ApiError)) return null;
  const named = (err.body as { mail_paused?: unknown } | undefined)?.mail_paused ?? err.code;
  return isEmailPauseCode(named) ? named : null;
};

/** Why a breached sign-in carries no code: this instance emails none, its email is paused, or no more can be sent yet. */
function signInBreached(err: unknown): AuthErrorCopy {
  const wait = retryAfterOf(err);
  const paused = emailPauseOf(err);
  const title = "This password can't sign in any more";
  if (paused) {
    return {
      title,
      body: `It appears in known data breaches. ${pausedBecause(paused, wait, "no code to choose a new one can be emailed to you")}`,
      action: "none",
    };
  }
  return {
    title,
    body:
      wait === null
        ? "It appears in known data breaches. Ask an owner of this Sarati to set a new password for you."
        : `It appears in known data breaches. No more codes can be emailed to you for now, so try again in ${waitText(wait)} to choose a new one.`,
    action: "none",
  };
}

/** The reset a breached sign-in's refusal carries, when the instance emailed one. */
function breachedReset(err: unknown): api.PendingSignUp | null {
  if (!(err instanceof api.ApiError) || err.code !== "password_breached") return null;
  const body = err.body as Partial<api.PendingSignUp> | undefined;
  return typeof body?.challenge_id === "string" ? (body as api.PendingSignUp) : null;
}

const ALERT_TONES = {
  danger: { fill: "var(--orchestr-danger-tint)", title: "var(--orchestr-danger)" },
  warning: { fill: "var(--orchestr-warning-tint)", title: "var(--orchestr-warning)" },
} as const;

/** One `role="alert"` region: an error's title, what to do, and the one way out it offers; a `warning` tells of something in the way rather than a refusal. */
export function AuthAlert({
  error,
  id,
  tone = "danger",
  children,
}: {
  error: AuthErrorCopy;
  id: string;
  tone?: keyof typeof ALERT_TONES;
  children?: React.ReactNode;
}) {
  return (
    <div
      id={id}
      role="alert"
      className="rounded-lg px-3 py-2.5 text-xs leading-relaxed"
      style={{ background: ALERT_TONES[tone].fill, color: "var(--orchestr-ink)" }}
    >
      <p className="m-0 font-medium" style={{ color: ALERT_TONES[tone].title }}>
        {error.title}
      </p>
      <p className="m-0 mt-0.5" style={{ color: "var(--orchestr-ink-muted)" }}>
        {error.body}
      </p>
      {children}
    </div>
  );
}

/** Email + password form for local auth, used by the sign-in screen and the join page. */
export function LocalAuthForm({
  kind,
  fields,
  onFieldsChange,
  inviteToken,
  submitLabel,
  signInHref,
  onSignedIn,
  onSecondFactor,
  onPending,
  resetHref,
  onBreached,
  botCheck,
  withoutInviteHref,
  otherWaysHint,
}: LocalAuthFormProps) {
  const registering = kind === "register";
  const [error, setError] = useState<{ copy: AuthErrorCopy; code?: string; ownAccount?: boolean; paused?: boolean } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const { name, email, password } = fields;
  const set = (field: keyof AuthFields) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onFieldsChange({ ...fields, [field]: e.target.value });

  const fieldBlocker = !email.trim()
    ? "Enter your email address"
    : !password
      ? "Enter your password"
      : registering
        ? lengthBlocker(password)
        : null;
  const checkBlocker = registering ? botCheckBlocker(botCheck) : null;
  const blocker = fieldBlocker ?? checkBlocker;

  const landed = async (answer: api.SignInAnswer) => {
    if (!api.isSecondFactorRequired(answer)) return onSignedIn(answer);
    setBusy(false);
    onSecondFactor(answer);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (blocker || busy) return;
    setError(null);
    setBusy(true);
    try {
      if (!registering) return await landed(await api.localLogin(email.trim(), password));
      const answer = await api.localRegister({
        email: email.trim(),
        password,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(inviteToken ? { invite_token: inviteToken } : {}),
        ...(botCheck?.token ? { bot_token: botCheck.token } : {}),
      }).finally(() => botCheck?.renew());
      if (api.isPendingSignUp(answer)) {
        setBusy(false);
        return onPending(answer, email.trim());
      }
      await landed(answer);
    } catch (err) {
      const reset = registering ? null : breachedReset(err);
      setBusy(false);
      if (reset && onBreached) return onBreached(reset, email.trim());
      const code = err instanceof api.ApiError ? err.code : undefined;
      const ownAccount = ownAccountOf(err);
      let copy = authErrorOf(err);
      if (inviteToken && code === "signup_closed") copy = withoutInviteHref ? inviteUnusable(ownAccount) : INVITE_SPENT;
      else if (!registering && code === "password_breached") copy = signInBreached(err);
      setError({ copy, code, ownAccount, paused: emailPauseOf(err) !== null });
    }
  };

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <div className="flex flex-col gap-4" aria-busy={busy || undefined}>
        {registering && (
          <div>
            <label htmlFor="local-name" className="block text-xs mb-1.5 font-medium" style={LABEL_STYLE}>
              Name
            </label>
            <input
              id="local-name"
              type="text"
              value={name}
              onChange={set("name")}
              readOnly={busy}
              maxLength={api.MAX_NAME_LENGTH}
              autoComplete="name"
              className="w-full py-2.5 px-3 rounded-lg text-sm outline-none read-only:opacity-60"
              style={INPUT_STYLE}
              placeholder="Your name"
            />
          </div>
        )}

        <div>
          <label htmlFor="local-email" className="block text-xs mb-1.5 font-medium" style={LABEL_STYLE}>
            Email
          </label>
          <input
            id="local-email"
            type="email"
            value={email}
            onChange={set("email")}
            readOnly={busy}
            required
            autoFocus
            autoComplete={registering ? "email" : "username"}
            aria-describedby={error ? ERROR_ID : undefined}
            className="w-full py-2.5 px-3 rounded-lg text-sm outline-none read-only:opacity-60"
            style={INPUT_STYLE}
            placeholder="you@example.com"
          />
        </div>

        <PasswordField
          id="local-password"
          label="Password"
          value={password}
          onChange={(value) => onFieldsChange({ ...fields, password: value })}
          fresh={registering}
          readOnly={busy}
          invalid={registering && NEW_PASSWORD_CODES.has(error?.code ?? "")}
          describedBy={error ? ERROR_ID : undefined}
          labelAside={
            !registering && resetHref ? (
              <Link
                href={resetHref}
                onClick={() => offerResetEmail(email)}
                className="text-xs hover:underline underline-offset-2"
                style={{ color: "var(--orchestr-ink-muted)" }}
              >
                Forgot password?
              </Link>
            ) : undefined
          }
        />
      </div>

      {error && (
        <AuthAlert error={error.copy} id={ERROR_ID}>
          {error.copy.action === "sign_in" && (
            <Link href={signInHref} className="inline-block mt-1.5 font-medium underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
              Sign in instead
            </Link>
          )}
          {error.paused && otherWaysHint && <p className="m-0 mt-1.5">{otherWaysHint}</p>}
          {withoutInviteHref && error.ownAccount && INVITE_REFUSALS.has(error.code ?? "") && (
            <Link
              href={withoutInviteHref}
              className="inline-block mt-1.5 font-medium underline underline-offset-2"
              style={{ color: "var(--orchestr-ink)" }}
            >
              Continue without the invite
            </Link>
          )}
        </AuthAlert>
      )}

      {registering && botCheck?.widget}

      <div>
        <Button
          type="submit"
          variant="ai"
          disabled={Boolean(fieldBlocker)}
          aria-disabled={busy || Boolean(checkBlocker) || undefined}
          data-waiting={checkBlocker ? "" : undefined}
          className={`w-full ${WAITING_BUTTON}`}
        >
          {busy && <Loader2 className="animate-spin" aria-hidden />}
          {busy ? (registering ? "Creating account..." : "Signing in...") : submitLabel}
        </Button>
        {blocker && (
          <p className="text-[11px] mt-1.5 m-0 text-center" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {blocker}
          </p>
        )}
      </div>
    </form>
  );
}

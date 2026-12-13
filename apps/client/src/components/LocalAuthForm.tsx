"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import * as api from "@/api/client";
import { lengthBlocker, PasswordField } from "@/components/PasswordField";
import { Button } from "@/components/ui/button";
import { authErrorOf, NEW_PASSWORD_CODES, retryAfterOf, waitText, type AuthErrorCopy } from "@/lib/authErrors";
import { offerResetEmail } from "@/lib/resetEmail";

const INPUT_STYLE = {
  background: "var(--orchestr-accent-tint)",
  border: "1px solid var(--orchestr-line)",
  color: "var(--orchestr-ink)",
} as const;
const LABEL_STYLE = { color: "var(--orchestr-ink-muted)" } as const;
const ERROR_ID = "local-auth-error";
const NAME_MAX_LENGTH = 80;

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
  /** Runs when the sign-up waits for the code emailed to `email`. */
  onPending: (pending: api.PendingSignUp, email: string) => void;
  /** Where "Forgot password?" goes, beside a sign-in's password; omitted where no reset can be emailed. */
  resetHref?: string;
  /** Runs when a sign-in's password turned out breached and a reset code was emailed to `email`. */
  onBreached?: (pending: api.PendingSignUp, email: string) => void;
}

/** Why a breached sign-in carries no code: this instance emails none, or no more can be sent yet. */
function signInBreached(err: unknown): AuthErrorCopy {
  const wait = retryAfterOf(err);
  return {
    title: "This password can't sign in any more",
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

/** One `role="alert"` region: an error's title, what to do, and the one way out it offers. */
export function AuthAlert({ error, id, children }: { error: AuthErrorCopy; id: string; children?: React.ReactNode }) {
  return (
    <div
      id={id}
      role="alert"
      className="rounded-lg px-3 py-2.5 text-xs leading-relaxed"
      style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-ink)" }}
    >
      <p className="m-0 font-medium" style={{ color: "var(--orchestr-danger)" }}>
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
  onPending,
  resetHref,
  onBreached,
}: LocalAuthFormProps) {
  const registering = kind === "register";
  const [error, setError] = useState<{ copy: AuthErrorCopy; code?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const { name, email, password } = fields;
  const set = (field: keyof AuthFields) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onFieldsChange({ ...fields, [field]: e.target.value });

  const blocker = !email.trim()
    ? "Enter your email address"
    : !password
      ? "Enter your password"
      : registering
        ? lengthBlocker(password)
        : null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (blocker || busy) return;
    setError(null);
    setBusy(true);
    try {
      if (!registering) return await onSignedIn(await api.localLogin(email.trim(), password));
      const answer = await api.localRegister({
        email: email.trim(),
        password,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(inviteToken ? { invite_token: inviteToken } : {}),
      });
      if (api.isPendingSignUp(answer)) {
        setBusy(false);
        return onPending(answer, email.trim());
      }
      await onSignedIn(answer);
    } catch (err) {
      const reset = registering ? null : breachedReset(err);
      setBusy(false);
      if (reset && onBreached) return onBreached(reset, email.trim());
      const code = err instanceof api.ApiError ? err.code : undefined;
      setError({ copy: !registering && code === "password_breached" ? signInBreached(err) : authErrorOf(err), code });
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
              maxLength={NAME_MAX_LENGTH}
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
        </AuthAlert>
      )}

      <div>
        <Button type="submit" variant="ai" disabled={Boolean(blocker)} aria-disabled={busy || undefined} className="w-full">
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

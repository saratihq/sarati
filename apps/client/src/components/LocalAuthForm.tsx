"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import * as api from "@/api/client";
import { MIN_PASSWORD_LENGTH } from "@/api/client";
import { Button } from "@/components/ui/button";
import { authErrorOf, type AuthErrorCopy } from "@/lib/authErrors";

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
}: LocalAuthFormProps) {
  const registering = kind === "register";
  const [error, setError] = useState<AuthErrorCopy | null>(null);
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState(false);
  const { name, email, password } = fields;
  const set = (field: keyof AuthFields) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onFieldsChange({ ...fields, [field]: e.target.value });

  const short = MIN_PASSWORD_LENGTH - password.length;
  const blocker = !email.trim()
    ? "Enter your email address"
    : !password
      ? "Enter your password"
      : registering && short > 0
        ? `Password needs ${short} more character${short === 1 ? "" : "s"}`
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
      setError(authErrorOf(err));
      setBusy(false);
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

        <div>
          <label htmlFor="local-password" className="block text-xs mb-1.5 font-medium" style={LABEL_STYLE}>
            Password
          </label>
          <div className="relative">
            <input
              id="local-password"
              type={shown ? "text" : "password"}
              value={password}
              onChange={set("password")}
              readOnly={busy}
              required
              minLength={registering ? MIN_PASSWORD_LENGTH : undefined}
              autoComplete={registering ? "new-password" : "current-password"}
              aria-describedby={[registering && "local-password-hint", error && ERROR_ID].filter(Boolean).join(" ") || undefined}
              className="w-full py-2.5 pl-3 pr-16 rounded-lg text-sm outline-none read-only:opacity-60"
              style={INPUT_STYLE}
              placeholder={registering ? `At least ${MIN_PASSWORD_LENGTH} characters` : "Enter your password"}
            />
            <button
              type="button"
              aria-pressed={shown}
              aria-label="Show password"
              onClick={() => setShown(!shown)}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 h-7 px-2 rounded-md text-xs bg-transparent border-0 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[var(--orchestr-accent-tint-strong)] hover:bg-[var(--orchestr-accent-tint)] aria-pressed:bg-[var(--orchestr-accent-tint-strong)]"
              style={{ color: shown ? "var(--orchestr-ink)" : "var(--orchestr-ink-muted)" }}
            >
              Show
            </button>
          </div>
          {registering && (
            <p
              id="local-password-hint"
              className="text-[11px] mt-1.5 m-0"
              style={{ color: short > 0 ? "var(--orchestr-ink-subtle)" : "var(--orchestr-success)" }}
            >
              {short > 0 ? `At least ${MIN_PASSWORD_LENGTH} characters — length beats symbols.` : "Long enough."}
            </p>
          )}
        </div>
      </div>

      {error && (
        <AuthAlert error={error} id={ERROR_ID}>
          {error.action === "sign_in" && (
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

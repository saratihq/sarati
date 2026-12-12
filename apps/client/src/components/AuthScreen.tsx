"use client";

import { useState, type ReactNode } from "react";
import type * as api from "@/api/client";
import { AuthHeading, AuthShell } from "@/components/AuthShell";
import { LocalAuthForm, NO_FIELDS, type AuthFields } from "@/components/LocalAuthForm";
import { SignInTerms } from "@/components/SignInTerms";
import { SignUpCodeStep, pendingFrom, type EndedSignUp, type PendingCode } from "@/components/SignUpCodeStep";
import { SsoButton } from "@/components/SsoButton";

const PENDING_KEY = "sarati.sign-up-code";

/** A sign-up waiting for its code as the tab keeps it, with the name it was made under. */
interface StoredSignUp {
  pending: PendingCode;
  name: string;
}

const isEnded = (value: unknown): value is EndedSignUp => {
  const ended = value as Partial<EndedSignUp> | null;
  return (
    typeof ended?.title === "string" &&
    typeof ended.body === "string" &&
    typeof ended.action === "string" &&
    (ended.startAt === null || typeof ended.startAt === "number")
  );
};

/** The sign-up this tab is confirming, kept across a reload — never the password — when it carries the same invite, ended or not. */
function storedSignUp(inviteToken: string | undefined): StoredSignUp | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(PENDING_KEY) ?? "null") as
      | (Partial<PendingCode> & { inviteToken?: string | null; name?: string })
      | null;
    if (!stored || stored.inviteToken !== (inviteToken ?? null)) return null;
    const { challengeId, email, resendAt, resendsLeft, expiresAt, ended } = stored;
    if (typeof challengeId !== "string" || typeof email !== "string") return null;
    if (typeof resendAt !== "number" || typeof resendsLeft !== "number" || typeof expiresAt !== "number") return null;
    return {
      pending: { challengeId, email, resendAt, resendsLeft, expiresAt, ...(isEnded(ended) ? { ended } : {}) },
      name: typeof stored.name === "string" ? stored.name : "",
    };
  } catch {
    return null;
  }
}

function keepSignUp(kept: StoredSignUp | null, inviteToken: string | undefined): void {
  if (kept) {
    window.sessionStorage.setItem(
      PENDING_KEY,
      JSON.stringify({ ...kept.pending, name: kept.name, inviteToken: inviteToken ?? null }),
    );
  } else {
    window.sessionStorage.removeItem(PENDING_KEY);
  }
}

function OrDivider() {
  return (
    <div className="flex items-center gap-3 my-5" role="separator">
      <span className="h-px flex-1" style={{ background: "var(--orchestr-line)" }} />
      <span className="text-[11px] uppercase tracking-wide" style={{ color: "var(--orchestr-ink-subtle)" }}>
        or
      </span>
      <span className="h-px flex-1" style={{ background: "var(--orchestr-line)" }} />
    </div>
  );
}

export interface AuthScreenProps {
  /** The doors this screen offers. */
  password: boolean;
  sso: boolean;
  /** `register` makes an account, `signin` signs one in. */
  kind: "signin" | "register";
  /** The tab's title, and the heading and subtitle over the doors. */
  documentTitle: string;
  title: string;
  subtitle: ReactNode;
  submitLabel: string;
  status: Pick<api.LocalAuthStatus, "terms_url" | "privacy_policy_url">;
  /** The invite every door carries, if any. */
  inviteToken?: string;
  /** Where single sign-on comes back to. */
  returnTo: string;
  /** Where "Sign in instead" goes for an address that already has an account. */
  signInHref: string;
  footer?: ReactNode;
  onSignedIn: (grant: api.LocalSessionGrant) => void | Promise<void>;
}

/** The sign-in, sign-up and join screen: single sign-on and the email form under an "or", then any emailed-code step. */
export function AuthScreen(props: AuthScreenProps) {
  const { password, sso, kind, inviteToken } = props;
  const [restored] = useState(() => storedSignUp(inviteToken));
  const [fields, setFields] = useState<AuthFields>(() =>
    restored ? { name: restored.name, email: restored.pending.email, password: "" } : NO_FIELDS,
  );
  const [pending, setPending] = useState<PendingCode | null>(restored?.pending ?? null);

  const pendingNow = (next: PendingCode | null) => {
    keepSignUp(next && { pending: next, name: fields.name }, inviteToken);
    setPending(next);
  };
  const signedIn = async (grant: api.LocalSessionGrant) => {
    keepSignUp(null, inviteToken);
    await props.onSignedIn(grant);
  };

  if (pending) {
    return (
      <AuthShell title="Check your email">
        <SignUpCodeStep
          pending={pending}
          onPendingChange={pendingNow}
          onVerified={signedIn}
          onBack={() => pendingNow(null)}
          signInHref={props.signInHref}
        />
      </AuthShell>
    );
  }

  return (
    <AuthShell title={props.documentTitle}>
      <AuthHeading title={props.title} subtitle={props.subtitle} />
      {sso && <SsoButton returnTo={props.returnTo} inviteToken={inviteToken} primary={!password} />}
      {sso && password && <OrDivider />}
      {password && (
        <LocalAuthForm
          kind={kind}
          fields={fields}
          onFieldsChange={setFields}
          inviteToken={inviteToken}
          submitLabel={props.submitLabel}
          signInHref={props.signInHref}
          onSignedIn={signedIn}
          onPending={(answer, email) => {
            setFields({ ...fields, password: "" });
            pendingNow(pendingFrom(answer, email));
          }}
        />
      )}
      <SignInTerms status={props.status} />
      {props.footer}
    </AuthShell>
  );
}

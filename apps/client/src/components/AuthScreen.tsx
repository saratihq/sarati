"use client";

import { useState, type ReactNode } from "react";
import { Mail } from "lucide-react";
import type * as api from "@/api/client";
import { AuthHeading, AuthShell } from "@/components/AuthShell";
import { useBotCheck, useClickCheck } from "@/components/BotCheck";
import { LocalAuthForm, NO_FIELDS, type AuthFields } from "@/components/LocalAuthForm";
import { SignInTerms } from "@/components/SignInTerms";
import { pendingFrom, restoredPending, type PendingCode } from "@/components/EmailedCode";
import { keepReset, ResetCodeStep, resumableReset, SentTo } from "@/components/PasswordReset";
import { ProviderButtons } from "@/components/ProviderButtons";
import { SecondFactorStep } from "@/components/SecondFactorStep";
import { SignUpCodeStep } from "@/components/SignUpCodeStep";
import { Button } from "@/components/ui/button";
import { beginProviderFlow } from "@/lib/providerFlow";
import { providerList } from "@/lib/signInProviders";
import { BREACHED_RESET_KEY, resetHrefFor } from "@/lib/resetEmail";
import { keepSecondFactorStep, keptSecondFactorStep, type KeptStep, type StepDoor } from "@/lib/secondFactor";

const PENDING_KEY = "sarati.sign-up-code";

// The doors this screen signs in through: a password, and the reset a breached one is sent.
const OWN_DOORS: readonly StepDoor[] = ["password", "reset"];

/** A sign-up waiting for its code as the tab keeps it, with the name it was made under. */
interface StoredSignUp {
  pending: PendingCode;
  name: string;
}

/** The sign-up this tab is confirming, kept across a reload — never the password — when it carries the same invite, ended or not. */
function storedSignUp(inviteToken: string | undefined): StoredSignUp | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(PENDING_KEY) ?? "null") as
      | (Partial<PendingCode> & { inviteToken?: string | null; name?: string })
      | null;
    if (!stored || stored.inviteToken !== (inviteToken ?? null)) return null;
    const pending = restoredPending(stored);
    return pending && { pending, name: typeof stored.name === "string" ? stored.name : "" };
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
  providers: readonly api.SignInProvider[];
  /** Keeps the email form behind "Continue with email", so the providers lead. */
  providersLead?: boolean;
  /** `register` makes an account, `signin` signs one in. */
  kind: "signin" | "register";
  /** The tab's title, and the heading and subtitle over the doors. */
  documentTitle: string;
  title: string;
  subtitle: ReactNode;
  submitLabel: string;
  status: Pick<api.LocalAuthStatus, "terms_url" | "privacy_policy_url"> &
    Partial<Pick<api.LocalAuthStatus, "password_reset" | "bot_check" | "open_signup">>;
  /** The invite every door carries, if any. */
  inviteToken?: string;
  /** Where a provider sign-in comes back to. */
  returnTo: string;
  /** Where "Sign in instead" goes for an address that already has an account. */
  signInHref: string;
  /** Where "Continue without the invite" goes when the invite refuses the address; set where sign-up is open. */
  withoutInviteHref?: string;
  /** It follows a "Try again", which held focus and is gone, so its heading takes it, unless the email form is here, whose email field does. */
  retried?: boolean;
  footer?: ReactNode;
  /** Called once it signs in: with the grant, or null when a second step carried on in the session this browser already holds. */
  onSignedIn: (grant: api.LocalSessionGrant | null) => void | Promise<void>;
}

/** The sign-in, sign-up and join screen: Google, GitHub and single sign-on, then the email form (or the button that opens it) under an "or", then any emailed-code step. */
export function AuthScreen(props: AuthScreenProps) {
  const { password, providers, kind, inviteToken, returnTo } = props;
  const check = useBotCheck(props.status, "sign_up");
  // A sign-in makes an account only through a provider the instance opened to strangers, so only those run the check there.
  const providerCheck =
    kind === "register" || providers.some((provider) => props.status.open_signup?.includes(provider as api.OpenSignUpDoor));
  const clickCheck = useClickCheck(providerCheck ? props.status : null, "sign_up");
  const [restored] = useState(() => storedSignUp(inviteToken));
  const [fields, setFields] = useState<AuthFields>(() =>
    restored ? { name: restored.name, email: restored.pending.email, password: "" } : NO_FIELDS,
  );
  const [pending, setPending] = useState<PendingCode | null>(restored?.pending ?? null);
  const [emailAsked, setEmailAsked] = useState(!props.providersLead || restored !== null);
  const [breached, setBreached] = useState<PendingCode | null>(() => (kind === "signin" ? resumableReset(BREACHED_RESET_KEY) : null));
  const [step, setStep] = useState<{ kept: KeptStep; restored: boolean } | null>(() => {
    const kept = keptSecondFactorStep(OWN_DOORS);
    return kept && { kept, restored: true };
  });
  const [steppedBack, setSteppedBack] = useState(false);
  const stepNow = (answer: api.SecondFactorRequired, door: "password" | "reset") =>
    setStep({ kept: keepSecondFactorStep(answer, door), restored: false });
  const providerButtons = (primary: boolean) =>
    providers.length > 0 && (
      <ProviderButtons
        providers={providers}
        primary={primary}
        botCheck={clickCheck}
        onStart={(provider, botToken) =>
          beginProviderFlow(provider, { purpose: "sign_in", returnTo, inviteToken, ...(botToken ? { botToken } : {}) })
        }
      />
    );
  const breachedNow = (next: PendingCode | null) => {
    keepReset(next, BREACHED_RESET_KEY);
    setBreached(next);
  };

  const pendingNow = (next: PendingCode | null) => {
    keepSignUp(next && { pending: next, name: fields.name }, inviteToken);
    setPending(next);
  };
  const signedIn = async (grant: api.LocalSessionGrant) => {
    keepSignUp(null, inviteToken);
    await props.onSignedIn(grant);
  };

  if (step) {
    return (
      <AuthShell title="Two-step verification">
        <SecondFactorStep
          key={step.kept.token}
          step={step.kept}
          restored={step.restored}
          onSignedIn={props.onSignedIn}
          onBack={() => {
            setSteppedBack(true);
            setStep(null);
          }}
        />
      </AuthShell>
    );
  }

  if (breached) {
    return (
      <AuthShell title="Choose a new password">
        <ResetCodeStep
          pending={breached}
          onPendingChange={breachedNow}
          onSignedIn={async (grant) => {
            keepReset(null, BREACHED_RESET_KEY);
            await props.onSignedIn(grant);
          }}
          onSecondFactor={(answer) => {
            breachedNow(null);
            stepNow(answer, "reset");
          }}
          onBack={() => breachedNow(null)}
          backLabel="Back to sign in"
          title="Choose a new password"
          subtitle={
            <SentTo
              lead="That password appears in known data breaches, so it can't sign in any more. We sent a code to"
              email={breached.email}
              tail="Enter it with a new password."
            />
          }
        />
      </AuthShell>
    );
  }

  if (pending) {
    return (
      <AuthShell title="Check your email">
        <SignUpCodeStep
          pending={pending}
          onPendingChange={pendingNow}
          onVerified={signedIn}
          onSecondFactor={(answer) => {
            pendingNow(null);
            stepNow(answer, "password");
          }}
          onBack={() => pendingNow(null)}
          signInHref={props.signInHref}
          otherWays={providerButtons(false)}
        />
      </AuthShell>
    );
  }

  return (
    <AuthShell title={props.documentTitle}>
      <AuthHeading title={props.title} subtitle={props.subtitle} focus={(props.retried || steppedBack) && "once"} />
      {providerButtons(!password)}
      {providers.length > 0 && password && <OrDivider />}
      {password && !emailAsked && (
        <Button type="button" variant="secondary" size="lg" className="w-full gap-3" onClick={() => setEmailAsked(true)}>
          <Mail className="size-5" aria-hidden />
          Continue with email
        </Button>
      )}
      {password && emailAsked && (
        <LocalAuthForm
          kind={kind}
          fields={fields}
          onFieldsChange={setFields}
          inviteToken={inviteToken}
          submitLabel={props.submitLabel}
          signInHref={props.signInHref}
          onSignedIn={signedIn}
          onSecondFactor={(answer) => {
            setFields({ ...fields, password: "" });
            stepNow(answer, "password");
          }}
          onPending={(answer, email) => {
            setFields({ ...fields, password: "" });
            pendingNow(pendingFrom(answer, email));
          }}
          resetHref={props.status.password_reset ? resetHrefFor(props.returnTo) : undefined}
          onBreached={(answer, email) => {
            setFields({ ...fields, password: "" });
            breachedNow(pendingFrom(answer, email));
          }}
          botCheck={kind === "register" ? check : undefined}
          withoutInviteHref={props.withoutInviteHref}
          otherWaysHint={
            kind === "register" && providers.length > 0
              ? `Continuing with ${providerList(providers)} above needs no email.`
              : undefined
          }
        />
      )}
      <SignInTerms status={props.status} />
      {props.footer}
    </AuthShell>
  );
}

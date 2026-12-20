"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import * as api from "@/api/client";
import { AuthHeading, AuthShell } from "@/components/AuthShell";
import {
  CODE_LENGTH,
  CodeErrorActions,
  CodeHint,
  CodeInput,
  codeOf,
  EmailPauseNotice,
  EndedStep,
  endsOn,
  pendingFrom,
  ResendControls,
  restoredPending,
  useCodeStep,
  type CodeStepRules,
  type PendingCode,
} from "@/components/EmailedCode";
import { useBotCheck } from "@/components/BotCheck";
import { AuthAlert, botCheckBlocker, WAITING_BUTTON } from "@/components/LocalAuthForm";
import { lengthBlocker, PasswordField } from "@/components/PasswordField";
import { SecondFactorStep } from "@/components/SecondFactorStep";
import { Button } from "@/components/ui/button";
import { authErrorOf, NEW_PASSWORD_CODES, type AuthErrorCopy } from "@/lib/authErrors";
import { offerResetEmail, offeredResetEmail, RESET_KEY } from "@/lib/resetEmail";
import { keepSecondFactorStep, keptSecondFactorStep, type KeptStep } from "@/lib/secondFactor";

const ERROR_ID = "reset-error";

/** Keep `pending` under `key` for {@link resumableReset}, or forget it. */
export function keepReset(pending: PendingCode | null, key = RESET_KEY): void {
  if (pending) window.sessionStorage.setItem(key, JSON.stringify(pending));
  else window.sessionStorage.removeItem(key);
}

/** The reset this tab kept under `key`, ended or not, to take up again after a reload — never a password; one that ended because no reset could be emailed is forgotten, so the screen asks afresh. */
export function resumableReset(key = RESET_KEY): PendingCode | null {
  if (typeof window === "undefined") return null;
  let kept: PendingCode | null;
  try {
    kept = restoredPending(JSON.parse(window.sessionStorage.getItem(key) ?? "null") as Partial<PendingCode> | null);
  } catch {
    return null;
  }
  if (!kept?.ended?.final) return kept;
  keepReset(null, key);
  return null;
}

const RESET_LAPSED: AuthErrorCopy = {
  title: "This reset has expired",
  body: "Its codes can't be used any more.",
  action: "start_over",
};

const RESET: CodeStepRules = {
  subject: "reset",
  lapsed: RESET_LAPSED,
  // A reset no code can finish any more: the instance stopped sending mail, or its guesses or time are spent.
  ends: endsOn("password_reset_unavailable"),
  final: (err) => codeOf(err) === "password_reset_unavailable",
  send: api.resendPasswordReset,
};

export interface ResetCodeStepProps {
  pending: PendingCode;
  onPendingChange: (pending: PendingCode) => void;
  onSignedIn: (grant: api.LocalSessionGrant) => void | Promise<void>;
  /** Runs when the reset's account waits for a second factor, the reset spent. */
  onSecondFactor: (step: api.SecondFactorRequired) => void;
  onBack: () => void;
  /** What the way back says. */
  backLabel: string;
  /** Where the way back to sign in goes once no reset can be emailed here; without it, that way back is `onBack`. */
  signInHref?: string;
  title: string;
  subtitle: ReactNode;
}

/** The code emailed for a reset and the new password together, sending the code again after its countdown, and the way back. */
export function ResetCodeStep({
  pending,
  onPendingChange,
  onSignedIn,
  onSecondFactor,
  onBack,
  backLabel,
  signInHref,
  title,
  subtitle,
}: ResetCodeStepProps) {
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"reset" | "resend" | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const step = useCodeStep(pending, onPendingChange, RESET);
  const { error } = step;
  const onPassword = error !== null && NEW_PASSWORD_CODES.has(step.errorCode ?? "");

  const blocker =
    code.length !== CODE_LENGTH ? `Enter the ${CODE_LENGTH}-digit code` : !password ? "Enter a new password" : lengthBlocker(password);

  const reset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (blocker || busy) return;
    setBusy("reset");
    step.clear();
    try {
      const answer = await api.completePasswordReset(pending.challengeId, code, password);
      if (!api.isSecondFactorRequired(answer)) return await onSignedIn(answer);
      setBusy(null);
      onSecondFactor(answer);
    } catch (err) {
      step.refused(err, "verify");
      setBusy(null);
      if (NEW_PASSWORD_CODES.has(codeOf(err) ?? "")) return document.getElementById("reset-password")?.focus();
      setCode("");
      codeRef.current?.focus();
    }
  };

  const resend = async () => {
    if (busy) return;
    setBusy("resend");
    if (await step.resend()) setCode("");
    setBusy(null);
    codeRef.current?.focus();
  };

  if (pending.ended) {
    return <EndedStep ended={pending.ended} now={step.now} onBack={onBack} backLabel={backLabel} signInHref={signInHref} />;
  }

  const codeError = error && !onPassword ? ERROR_ID : null;
  return (
    <div>
      <AuthHeading title={title} subtitle={<span id="reset-code-sent">{subtitle}</span>} focus />
      <EmailPauseNotice step={step} id="reset-code-paused" />
      <form className="flex flex-col gap-4" onSubmit={(e) => void reset(e)}>
        <div className="flex flex-col gap-4" aria-busy={busy === "reset" || undefined}>
          <div>
            <label htmlFor="reset-code" className="block text-xs mb-1.5 font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
              Verification code
            </label>
            <CodeInput
              id="reset-code"
              inputRef={codeRef}
              value={code}
              onChange={setCode}
              busy={busy !== null}
              invalid={codeError !== null}
              describedBy={["reset-code-sent", codeError ?? "reset-code-hint"].join(" ")}
            />
            <CodeHint id="reset-code-hint" codeLeft={step.codeLeft} />
          </div>
          <PasswordField
            id="reset-password"
            label="New password"
            value={password}
            onChange={setPassword}
            fresh
            readOnly={busy !== null}
            invalid={onPassword}
            describedBy={onPassword ? ERROR_ID : undefined}
          />
        </div>

        {error && (
          <AuthAlert error={error} id={ERROR_ID}>
            <CodeErrorActions
              step={step}
              error={error}
              resendsLeft={pending.resendsLeft}
              onResend={() => void resend()}
              onBack={onBack}
            />
          </AuthAlert>
        )}

        <div>
          <Button type="submit" variant="ai" className="w-full" disabled={Boolean(blocker) || busy !== null}>
            {busy === "reset" && <Loader2 className="animate-spin" aria-hidden />}
            {busy === "reset" ? "Resetting password..." : "Reset password"}
          </Button>
          {blocker && (
            <p className="text-[11px] mt-1.5 m-0 text-center" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {blocker}
            </p>
          )}
        </div>
      </form>

      <ResendControls
        step={step}
        resendsLeft={pending.resendsLeft}
        lastCode="That was the last code for this reset."
        busy={busy !== null}
        sending={busy === "resend"}
        onResend={() => void resend()}
        onBack={onBack}
        backLabel={backLabel}
      />
    </div>
  );
}

/** The address and the code, side by side as the person reads them. */
export function SentTo({ lead, email, tail }: { lead: string; email: string; tail?: string }) {
  return (
    <>
      {lead}
      <span className="block font-medium break-words" style={{ color: "var(--orchestr-ink)" }}>
        {email}
      </span>
      {tail}
    </>
  );
}

/** `/forgot-password` on an instance that emails reset codes: the address, then the code and a new password together, then signed in. */
export function PasswordReset({
  status,
  signInHref,
  onSignedIn,
}: {
  /** The bot check the request passes, as the instance's status names it. */
  status?: Pick<api.LocalAuthStatus, "bot_check">;
  signInHref: string;
  /** Called once it signs in: with the grant, or null when a second step carried on in the session this browser already holds. */
  onSignedIn: (grant: api.LocalSessionGrant | null) => void | Promise<void>;
}) {
  const check = useBotCheck(status, "password_reset");
  const [step, setStep] = useState<{ kept: KeptStep; restored: boolean } | null>(() => {
    const kept = keptSecondFactorStep(["reset"]);
    return kept && { kept, restored: true };
  });
  const [pending, setPending] = useState<PendingCode | null>(resumableReset);
  const [email, setEmail] = useState(() => pending?.email ?? offeredResetEmail());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AuthErrorCopy | null>(null);

  // An offered address is for this visit only, so it can't outlive the navigation it was made for.
  useEffect(() => offerResetEmail(""), []);

  const pendingNow = (next: PendingCode | null) => {
    keepReset(next);
    setPending(next);
  };

  if (step) {
    return (
      <AuthShell title="Two-step verification">
        <SecondFactorStep
          key={step.kept.token}
          step={step.kept}
          restored={step.restored}
          onSignedIn={onSignedIn}
          onBack={() => setStep(null)}
          backHref={signInHref}
        />
      </AuthShell>
    );
  }

  if (pending) {
    return (
      <AuthShell title="Check your email">
        <ResetCodeStep
          pending={pending}
          onPendingChange={pendingNow}
          onSignedIn={async (grant) => {
            keepReset(null);
            await onSignedIn(grant);
          }}
          onSecondFactor={(answer) => {
            pendingNow(null);
            setStep({ kept: keepSecondFactorStep(answer, "reset"), restored: false });
          }}
          onBack={() => pendingNow(null)}
          backLabel="Use a different email"
          signInHref={signInHref}
          title="Check your email"
          subtitle={<SentTo lead="If an account uses this address, we sent it a code:" email={pending.email} />}
        />
      </AuthShell>
    );
  }

  const waiting = botCheckBlocker(check);
  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const address = email.trim();
    if (!address || busy || waiting) return;
    setBusy(true);
    setError(null);
    try {
      const answer = check.token ? api.requestPasswordReset(address, check.token) : api.requestPasswordReset(address);
      pendingNow(pendingFrom(await answer, address));
    } catch (err) {
      setError(authErrorOf(err, undefined, "reset"));
    }
    check.renew();
    setBusy(false);
  };

  return (
    <AuthShell title="Reset your password">
      <AuthHeading title="Reset your password" subtitle="Enter the email you sign in with and we'll send you a code to choose a new password." />
      <form onSubmit={(e) => void send(e)} className="flex flex-col gap-4">
        <div>
          <label htmlFor="reset-email" className="block text-xs mb-1.5 font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
            Email
          </label>
          <input
            id="reset-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            readOnly={busy}
            required
            autoFocus
            autoComplete="email"
            aria-describedby={error ? ERROR_ID : undefined}
            className="w-full py-2.5 px-3 rounded-lg text-sm outline-none read-only:opacity-60"
            style={{
              background: "var(--orchestr-accent-tint)",
              border: "1px solid var(--orchestr-line)",
              color: "var(--orchestr-ink)",
            }}
            placeholder="you@example.com"
          />
        </div>
        {error && <AuthAlert error={error} id={ERROR_ID} />}
        {check.widget}
        <div>
          <Button
            type="submit"
            variant="ai"
            className={`w-full ${WAITING_BUTTON}`}
            disabled={!email.trim()}
            aria-disabled={busy || Boolean(waiting) || undefined}
            data-waiting={waiting ? "" : undefined}
          >
            {busy && <Loader2 className="animate-spin" aria-hidden />}
            {busy ? "Sending code..." : "Send code"}
          </Button>
          {waiting && email.trim() && (
            <p className="text-[11px] mt-1.5 m-0 text-center" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {waiting}
            </p>
          )}
        </div>
      </form>
      <p className="text-center text-xs mt-6 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {"Remembered it? "}
        <Link href={signInHref} className="underline underline-offset-2" style={{ color: "var(--orchestr-ink-muted)" }}>
          Back to sign in
        </Link>
      </p>
    </AuthShell>
  );
}

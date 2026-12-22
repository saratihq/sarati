"use client";

import { useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import * as api from "@/api/client";
import { AuthHeading } from "@/components/AuthShell";
import {
  CODE_LENGTH,
  CodeErrorActions,
  CodeHint,
  CodeInput,
  codeOf,
  EmailPauseNotice,
  EndedStep,
  endsOn,
  ResendControls,
  useCodeStep,
  type CodeStepRules,
  type PendingCode,
} from "@/components/EmailedCode";
import { AuthAlert } from "@/components/LocalAuthForm";
import { Button } from "@/components/ui/button";
import { MAYBE_SIGNED_UP, type AuthErrorCopy } from "@/lib/authErrors";

const SIGN_UP_LAPSED: AuthErrorCopy = {
  title: "This sign-up has expired",
  body: "Its codes can't be used any more.",
  action: "start_over",
};

const SIGN_UP: CodeStepRules = {
  subject: "sign-up",
  lapsed: SIGN_UP_LAPSED,
  // A sign-up no code can open any more: its invite is gone, its address taken, its guesses or time spent.
  ends: endsOn("signup_closed", "email_taken"),
  send: api.resendSignUpCode,
};

/** The rules once a code got no answer: one that worked is spent, so the next, refused before it was to stop working, or a resend, finds the sign-up gone. */
function afterUnheard({ expiresAt }: PendingCode): CodeStepRules {
  const spent = (err: unknown) => codeOf(err) === "code_expired" && Date.now() < expiresAt;
  return {
    ...SIGN_UP,
    lapsed: MAYBE_SIGNED_UP,
    explain: (err) => (spent(err) ? MAYBE_SIGNED_UP : undefined),
    ends: (err, during) => spent(err) || SIGN_UP.ends(err, during),
  };
}

export interface SignUpCodeStepProps {
  pending: PendingCode;
  onPendingChange: (pending: PendingCode) => void;
  onVerified: (grant: api.LocalSessionGrant) => void | Promise<void>;
  /** Runs when the account it opened waits for a second factor. */
  onSecondFactor: (step: api.SecondFactorRequired) => void;
  /** Back to the form, as it was left, to use another address or start again. */
  onBack: () => void;
  /** Where "Sign in instead" goes when the address turned out to have an account. */
  signInHref: string;
  /** The ways in that need no email, offered while this Sarati can't send one. */
  otherWays?: ReactNode;
}

/** "Check your email": the 6-digit code sent to the sign-up's address, sending it again after its countdown, and the way back. */
export function SignUpCodeStep({
  pending,
  onPendingChange,
  onVerified,
  onSecondFactor,
  onBack,
  signInHref,
  otherWays,
}: SignUpCodeStepProps) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"verify" | "resend" | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const step = useCodeStep(pending, onPendingChange, pending.unheard ? afterUnheard(pending) : SIGN_UP);
  const { error } = step;

  const verify = async (digits: string) => {
    if (digits.length !== CODE_LENGTH || busy) return;
    setBusy("verify");
    step.clear();
    try {
      const answer = await api.verifySignUp(pending.challengeId, digits);
      if (!api.isSecondFactorRequired(answer)) return await onVerified(answer);
      setBusy(null);
      onSecondFactor(answer);
    } catch (err) {
      step.refused(err, "verify");
      setCode("");
      setBusy(null);
    }
  };

  const resend = async () => {
    if (busy) return;
    setBusy("resend");
    if (await step.resend()) setCode("");
    setBusy(null);
    codeRef.current?.focus();
  };

  const describedBy = ["sign-up-code-sent", error ? "sign-up-code-error" : "sign-up-code-hint"].join(" ");

  if (pending.ended) return <EndedStep ended={pending.ended} now={step.now} onBack={onBack} signInHref={signInHref} />;

  return (
    <div>
      <AuthHeading
        title="Check your email"
        subtitle={
          <span id="sign-up-code-sent">
            {"We sent a 6-digit code to "}
            <span className="block font-medium break-words" style={{ color: "var(--orchestr-ink)" }}>
              {pending.email}
            </span>
          </span>
        }
        focus
      />
      <EmailPauseNotice step={step} id="sign-up-code-paused" otherWays={otherWays} />
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void verify(code);
        }}
      >
        <div>
          <label htmlFor="sign-up-code" className="block text-xs mb-1.5 font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
            Verification code
          </label>
          <CodeInput
            id="sign-up-code"
            inputRef={codeRef}
            value={code}
            onChange={(digits) => {
              setCode(digits);
              if (digits.length === CODE_LENGTH) void verify(digits);
            }}
            busy={busy !== null}
            invalid={error !== null}
            describedBy={describedBy}
          />
          <CodeHint id="sign-up-code-hint" codeLeft={step.codeLeft} />
        </div>

        {error && (
          <AuthAlert error={error} id="sign-up-code-error">
            <CodeErrorActions
              step={step}
              error={error}
              resendsLeft={pending.resendsLeft}
              onResend={() => void resend()}
              onBack={onBack}
              signInHref={signInHref}
            />
          </AuthAlert>
        )}

        <Button type="submit" variant="ai" className="w-full" disabled={code.length !== CODE_LENGTH || busy !== null}>
          {busy === "verify" && <Loader2 className="animate-spin" aria-hidden />}
          {busy === "verify" ? "Checking code..." : "Continue"}
        </Button>
      </form>

      <ResendControls
        step={step}
        resendsLeft={pending.resendsLeft}
        lastCode="That was the last code for this sign-up."
        busy={busy !== null}
        sending={busy === "resend"}
        onResend={() => void resend()}
        onBack={onBack}
      />
    </div>
  );
}

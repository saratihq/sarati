"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import * as api from "@/api/client";
import { AuthHeading } from "@/components/AuthShell";
import { AuthAlert } from "@/components/LocalAuthForm";
import { Button } from "@/components/ui/button";
import { authErrorOf, retryAfterOf, waitText, type AuthErrorCopy } from "@/lib/authErrors";

/** How long a sign-up's code is, in digits. */
export const CODE_LENGTH = 6;

/** Why a sign-up can't finish any more, and when its address may be sent a code again. */
export interface EndedSignUp extends AuthErrorCopy {
  /** In epoch milliseconds, or null when it may be now. */
  startAt: number | null;
}

/** A sign-up waiting for its emailed code, as the screen keeps it: never the password. */
export interface PendingCode {
  challengeId: string;
  email: string;
  /** When the code may be sent again, in epoch milliseconds. */
  resendAt: number;
  resendsLeft: number;
  /** When the code just sent stops working, in epoch milliseconds. */
  expiresAt: number;
  /** Set once no code can open the sign-up. */
  ended?: EndedSignUp;
}

/** `answer` as the step keeps it, its resend and its code's life timed from now. */
export const pendingFrom = (answer: api.PendingSignUp, email: string): PendingCode => ({
  challengeId: answer.challenge_id,
  email,
  resendAt: Date.now() + answer.resend_after * 1000,
  resendsLeft: answer.resends_left,
  expiresAt: Date.now() + answer.expires_in * 1000,
});

const lifeOf = (minutes: number): string =>
  minutes < 1 ? "less than a minute" : `${minutes} minute${minutes === 1 ? "" : "s"}`;

const codeOf = (err: unknown): string | undefined => (err instanceof api.ApiError ? err.code : undefined);

// A sign-up no code can open any more: its invite is gone, its address taken, its guesses or time spent.
function endsSignUp(err: unknown, during: "verify" | "resend"): boolean {
  const code = codeOf(err);
  if (code === "signup_closed" || code === "email_taken") return true;
  if (code === "code_invalid") return authErrorOf(err).action === "start_over";
  return during === "resend" && code === "code_expired";
}

/** Now, in epoch milliseconds, taken again each second, and a way to take it at once. */
function useNow(): [number, () => void] {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return [now, () => setNow(Date.now())];
}

const digitsOf = (raw: string): string => raw.replace(/\D/g, "").slice(0, CODE_LENGTH);

/** One input for the whole code, drawn as six boxes: typing, pasting and a phone's one-time-code autofill all land in it. */
function CodeInput({
  inputRef,
  value,
  onChange,
  busy,
  invalid,
  describedBy,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (digits: string) => void;
  /** Read-only while the code is checked, so focus stays put for the next try. */
  busy: boolean;
  invalid: boolean;
  describedBy: string;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <div className="relative">
      <input
        ref={inputRef}
        id="sign-up-code"
        value={value}
        onChange={(e) => onChange(digitsOf(e.target.value))}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        readOnly={busy}
        aria-busy={busy || undefined}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        className="absolute inset-0 w-full h-full opacity-0 cursor-text read-only:cursor-default"
      />
      <div aria-hidden className="grid grid-cols-6 gap-2 pointer-events-none">
        {Array.from({ length: CODE_LENGTH }, (_, i) => {
          const active = focused && (i === value.length || (i === CODE_LENGTH - 1 && value.length === CODE_LENGTH));
          return (
            <div
              key={i}
              className="h-12 rounded-lg flex items-center justify-center text-lg font-semibold tabular-nums transition-colors"
              style={{
                background: "var(--orchestr-accent-tint)",
                color: "var(--orchestr-ink)",
                border: `1px solid ${
                  invalid ? "var(--orchestr-danger)" : active ? "var(--orchestr-ai)" : "var(--orchestr-line)"
                }`,
                boxShadow: active ? "0 0 0 3px var(--orchestr-ai-tint)" : undefined,
                opacity: busy ? 0.6 : 1,
              }}
            >
              {value[i] ?? ""}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface SignUpCodeStepProps {
  pending: PendingCode;
  onPendingChange: (pending: PendingCode) => void;
  onVerified: (grant: api.LocalSessionGrant) => void | Promise<void>;
  /** Back to the form, as it was left, to use another address or start again. */
  onBack: () => void;
  /** Where "Sign in instead" goes when the address turned out to have an account. */
  signInHref: string;
}

function EndedStep({ ended, now, onBack, signInHref }: { ended: EndedSignUp; now: number; onBack: () => void; signInHref: string }) {
  const wait = ended.startAt === null ? 0 : Math.max(0, Math.ceil((ended.startAt - now) / 1000));
  const subtitle = wait > 0 ? `${ended.body} You can start again in ${waitText(wait)}.` : ended.body;
  if (ended.action === "sign_in") {
    return (
      <div>
        <AuthHeading title={ended.title} subtitle={subtitle} focus />
        <div className="flex flex-col items-center gap-2">
          <Button asChild variant="ai" className="w-full">
            <Link href={signInHref}>Sign in instead</Link>
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={onBack}>
            Use a different email
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div>
      <AuthHeading title={ended.title} subtitle={subtitle} focus />
      <Button type="button" variant="ai" className="w-full" onClick={onBack}>
        {wait > 0 ? "Use a different email" : "Start again"}
      </Button>
    </div>
  );
}

/** "Check your email": the 6-digit code sent to the sign-up's address, sending it again after its countdown, and the way back. */
export function SignUpCodeStep({ pending, onPendingChange, onVerified, onBack, signInHref }: SignUpCodeStepProps) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"verify" | "resend" | null>(null);
  const [failure, setFailure] = useState<{ err: unknown; until: number | null } | null>(null);
  const [sent, setSent] = useState("");
  const codeRef = useRef<HTMLInputElement>(null);
  const [now, takeNow] = useNow();
  const wait = Math.max(0, Math.ceil((pending.resendAt - now) / 1000));
  const canResend = wait === 0 && pending.resendsLeft > 0;
  const errorWait = failure?.until == null ? null : Math.max(0, Math.ceil((failure.until - now) / 1000));
  const error = failure === null || errorWait === 0 ? null : authErrorOf(failure.err, errorWait ?? undefined);

  // A refusal is shown until the wait it names is over; one about this address's codes holds Resend as long, and one that ends the sign-up is kept with it.
  const refused = (err: unknown, during: "verify" | "resend") => {
    const waitS = retryAfterOf(err);
    const until = waitS === null ? null : Date.now() + waitS * 1000;
    const code = codeOf(err);
    const copy = during === "resend" && code === "code_expired" ? SIGN_UP_LAPSED : authErrorOf(err);
    const holdsResend = until !== null && (during === "resend" || code?.startsWith("code_") === true);
    onPendingChange({
      ...pending,
      resendAt: holdsResend ? until : pending.resendAt,
      resendsLeft: code === "too_many_codes" && waitS === null ? 0 : pending.resendsLeft,
      ...(endsSignUp(err, during) ? { ended: { ...copy, startAt: until } } : {}),
    });
    takeNow();
    setFailure({ err, until });
    setSent("");
  };

  const verify = async (digits: string) => {
    if (digits.length !== CODE_LENGTH || busy) return;
    setBusy("verify");
    setFailure(null);
    try {
      await onVerified(await api.verifySignUp(pending.challengeId, digits));
    } catch (err) {
      refused(err, "verify");
      setCode("");
      setBusy(null);
    }
  };

  const resend = async () => {
    if (busy) return;
    setBusy("resend");
    setFailure(null);
    try {
      const answer = await api.resendSignUpCode(pending.challengeId);
      onPendingChange(pendingFrom(answer, pending.email));
      takeNow();
      setCode("");
      setSent(`A new code is on its way to ${pending.email}.`);
    } catch (err) {
      refused(err, "resend");
    } finally {
      setBusy(null);
      codeRef.current?.focus();
    }
  };

  const describedBy = ["sign-up-code-sent", error ? "sign-up-code-error" : "sign-up-code-hint"].join(" ");
  const codeLeft = Math.max(0, Math.ceil((pending.expiresAt - now) / 1000));

  if (pending.ended) return <EndedStep ended={pending.ended} now={now} onBack={onBack} signInHref={signInHref} />;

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
          <p id="sign-up-code-hint" className="text-[11px] mt-1.5 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {codeLeft > 0
              ? `The code expires in ${lifeOf(Math.floor(codeLeft / 60))}. If it isn't in your inbox, check spam.`
              : "This code has expired."}
          </p>
        </div>

        {error && (
          <AuthAlert error={error} id="sign-up-code-error">
            {error.action === "resend" && canResend && (
              <button
                type="button"
                onClick={() => void resend()}
                className="mt-1.5 p-0 bg-transparent border-0 cursor-pointer font-medium underline underline-offset-2 text-xs"
                style={{ color: "var(--orchestr-ink)" }}
              >
                Send a new code
              </button>
            )}
            {(error.action === "start_over" || (error.action === "resend" && pending.resendsLeft === 0)) && (
              <button
                type="button"
                onClick={onBack}
                className="mt-1.5 p-0 bg-transparent border-0 cursor-pointer font-medium underline underline-offset-2 text-xs"
                style={{ color: "var(--orchestr-ink)" }}
              >
                Start again
              </button>
            )}
            {error.action === "sign_in" && (
              <Link href={signInHref} className="inline-block mt-1.5 font-medium underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
                Sign in instead
              </Link>
            )}
          </AuthAlert>
        )}

        <Button type="submit" variant="ai" className="w-full" disabled={code.length !== CODE_LENGTH || busy !== null}>
          {busy === "verify" && <Loader2 className="animate-spin" aria-hidden />}
          {busy === "verify" ? "Checking code..." : "Continue"}
        </Button>
      </form>

      <div className="mt-4 flex flex-col items-center gap-1 text-xs" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {pending.resendsLeft === 0 ? (
          <p className="m-0">That was the last code for this sign-up.</p>
        ) : canResend ? (
          <Button type="button" variant="link" size="sm" className="text-xs" disabled={busy !== null} onClick={() => void resend()}>
            {busy === "resend" ? "Sending a new code..." : "Resend code"}
          </Button>
        ) : (
          <p className="m-0 tabular-nums">{`Resend in ${wait < 60 ? `${wait}s` : waitText(wait)}`}</p>
        )}
        {sent && !canResend && (
          <p className="m-0" style={{ color: "var(--orchestr-success)" }}>
            New code sent. The one before it no longer works.
          </p>
        )}
        <Button type="button" variant="ghost" size="sm" className="mt-1" disabled={busy !== null} onClick={onBack}>
          Use a different email
        </Button>
      </div>
      <p className="sr-only" aria-live="polite">
        {canResend ? "You can ask for a new code now." : sent}
      </p>
    </div>
  );
}

const SIGN_UP_LAPSED: AuthErrorCopy = {
  title: "This sign-up has expired",
  body: "Its codes can't be used any more.",
  action: "start_over",
};

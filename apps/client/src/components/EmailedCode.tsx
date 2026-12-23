"use client";

import { useEffect, useState, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import * as api from "@/api/client";
import { AuthHeading } from "@/components/AuthShell";
import { AuthAlert } from "@/components/LocalAuthForm";
import { Button } from "@/components/ui/button";
import {
  authErrorOf,
  emailPauseNotice,
  isEmailPauseCode,
  retryAfterOf,
  unheard,
  waitText,
  type AuthErrorCopy,
  type CodeSubject,
} from "@/lib/authErrors";
import { EMAIL_PAUSE_WATCH_MS, useEmailPause } from "@/lib/useEmailPause";

/** How long an emailed code is, in digits. */
export const CODE_LENGTH = 6;

/** Why a sign-up or reset can't finish any more, and when its address may be sent a code again. */
export interface EndedCode extends AuthErrorCopy {
  /** In epoch milliseconds, or null when it may be now. */
  startAt: number | null;
  /** Set when starting again can't help either, so the only way on is back to sign in. */
  final?: boolean;
}

/** A sign-up or reset waiting for its emailed code, as the screen keeps it: never a password. */
export interface PendingCode {
  challengeId: string;
  email: string;
  /** When the code may be sent again, in epoch milliseconds. */
  resendAt: number;
  resendsLeft: number;
  /** When the code just sent stops working, in epoch milliseconds. */
  expiresAt: number;
  /** When it was sent, in epoch milliseconds; 0 when that isn't known. */
  sentAt: number;
  /** Set once a code got no answer, so it may have finished it. */
  unheard?: true;
  /** Set once no code can finish it. */
  ended?: EndedCode;
}

/** `answer` as the step keeps it, its resend and its code's life timed from now. */
export const pendingFrom = (answer: api.PendingSignUp, email: string): PendingCode => ({
  challengeId: answer.challenge_id,
  email,
  resendAt: Date.now() + answer.resend_after * 1000,
  resendsLeft: answer.resends_left,
  expiresAt: Date.now() + answer.expires_in * 1000,
  sentAt: Date.now(),
});

const isEnded = (value: unknown): value is EndedCode => {
  const ended = value as Partial<EndedCode> | null;
  return (
    typeof ended?.title === "string" &&
    typeof ended.body === "string" &&
    typeof ended.action === "string" &&
    (ended.startAt === null || typeof ended.startAt === "number")
  );
};

/** What a tab kept of a step it was on, as a {@link PendingCode}, ended or not, or null when it isn't one. */
export function restoredPending(stored: Partial<PendingCode> | null): PendingCode | null {
  if (!stored) return null;
  const { challengeId, email, resendAt, resendsLeft, expiresAt, sentAt, unheard, ended } = stored;
  if (typeof challengeId !== "string" || typeof email !== "string") return null;
  if (typeof resendAt !== "number" || typeof resendsLeft !== "number" || typeof expiresAt !== "number") return null;
  return {
    challengeId,
    email,
    resendAt,
    resendsLeft,
    expiresAt,
    sentAt: typeof sentAt === "number" ? sentAt : 0,
    ...(unheard === true ? { unheard } : {}),
    ...(isEnded(ended) ? { ended } : {}),
  };
}

const lifeOf = (minutes: number): string =>
  minutes < 1 ? "less than a minute" : `${minutes} minute${minutes === 1 ? "" : "s"}`;

/** The code a refusal names, if it is the service's. */
export const codeOf = (err: unknown): string | undefined => (err instanceof api.ApiError ? err.code : undefined);

/** Now, in epoch milliseconds, taken again each second, and a way to take it at once. */
export function useNow(): [number, () => void] {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return [now, () => setNow(Date.now())];
}

/** What a code step does with its code, its resend and the refusals of either. */
export interface CodeStepRules {
  subject: CodeSubject;
  /** What a resend says once the sign-up or reset has lapsed. */
  lapsed: AuthErrorCopy;
  /** The step's own copy for `err` in place of the sign-in screens', if it has one. */
  explain?: (err: unknown) => AuthErrorCopy | undefined;
  /** Whether `err` leaves no code able to finish it. */
  ends: (err: unknown, during: "verify" | "resend") => boolean;
  /** Whether `err`, once it ends it, leaves starting again no use either. */
  final?: (err: unknown) => boolean;
  /** Send the code again. */
  send: (challengeId: string) => Promise<api.PendingSignUp>;
}

/** How a code step words `err`: its own copy, else the sign-in screens', naming what its code was sent for. */
export const stepCopyOf = (rules: CodeStepRules, err: unknown, waitNow?: number): AuthErrorCopy =>
  rules.explain?.(err) ?? authErrorOf(err, waitNow, rules.subject);

/** A code step's `ends`: one of the `ending` codes, the last wrong guess, or a resend once its code has lapsed. */
export function endsOn(...ending: string[]): CodeStepRules["ends"] {
  return (err, during) => {
    const code = codeOf(err);
    if (code !== undefined && ending.includes(code)) return true;
    if (code === "code_invalid") return authErrorOf(err).action === "start_over";
    return during === "resend" && code === "code_expired";
  };
}

/** A code step's clock, its refusal, its resend and whether this Sarati's email is paused, watched for a while after each send: a refusal is shown until the wait it names is over; one about this address's codes holds Resend as long, and one that ends it is kept with `pending`. */
export function useCodeStep(
  pending: PendingCode,
  onPendingChange: (pending: PendingCode) => void,
  rules: CodeStepRules,
) {
  const [failure, setFailure] = useState<{ err: unknown; until: number | null } | null>(null);
  const [sent, setSent] = useState("");
  const [now, takeNow] = useNow();
  const codeLeft = Math.max(0, Math.ceil((pending.expiresAt - now) / 1000));
  const paused = useEmailPause(!pending.ended && now < pending.sentAt + EMAIL_PAUSE_WATCH_MS);
  const pauseLeft = paused === null ? 0 : Math.ceil((paused.until - Math.max(now, paused.seenAt)) / 1000);
  const wait = Math.max(0, Math.ceil((pending.resendAt - now) / 1000));
  const errorWait = failure?.until == null ? null : Math.max(0, Math.ceil((failure.until - now) / 1000));
  const copyOf = (err: unknown, waitNow?: number) => stepCopyOf(rules, err, waitNow);
  const error = failure === null || errorWait === 0 ? null : copyOf(failure.err, errorWait ?? undefined);

  const refused = (err: unknown, during: "verify" | "resend") => {
    const waitS = retryAfterOf(err);
    const until = waitS === null ? null : Date.now() + waitS * 1000;
    const code = codeOf(err);
    const copy = during === "resend" && code === "code_expired" ? rules.lapsed : copyOf(err);
    const holdsResend = until !== null && (during === "resend" || code?.startsWith("code_") === true);
    const ended = rules.ends(err, during) ? { ...copy, startAt: until, ...(rules.final?.(err) ? { final: true } : {}) } : null;
    onPendingChange({
      ...pending,
      resendAt: holdsResend ? until : pending.resendAt,
      resendsLeft: code === "too_many_codes" && waitS === null ? 0 : pending.resendsLeft,
      ...(during === "verify" && unheard(err) ? { unheard: true } : {}),
      ...(ended ? { ended } : {}),
    });
    takeNow();
    setFailure({ err, until });
    setSent("");
  };

  const resend = async (): Promise<boolean> => {
    setFailure(null);
    try {
      onPendingChange(pendingFrom(await rules.send(pending.challengeId), pending.email));
      takeNow();
      setSent(`A new code is on its way to ${pending.email}.`);
      return true;
    } catch (err) {
      refused(err, "resend");
      return false;
    }
  };

  return {
    now,
    wait,
    canResend: wait === 0 && pending.resendsLeft > 0,
    codeLeft,
    emailPause: paused === null || pauseLeft <= 0 ? null : emailPauseNotice(paused.code, pauseLeft),
    error,
    errorCode: error === null ? undefined : codeOf(failure?.err),
    sent,
    refused,
    clear: () => setFailure(null),
    resend,
  };
}

/** A code step as {@link useCodeStep} keeps it. */
export type CodeStep = ReturnType<typeof useCodeStep>;

/** While this Sarati's email is paused, or a code was refused for it: why a code won't arrive, unless the refusal already says so, then `otherWays` in, which need no email. */
export function EmailPauseNotice({
  step,
  id,
  otherWays,
  className = "mb-4",
}: {
  step: CodeStep;
  id: string;
  otherWays?: ReactNode;
  className?: string;
}) {
  const refused = isEmailPauseCode(step.errorCode);
  const notice = step.emailPause !== null && !refused;
  const offer = Boolean(otherWays) && (step.emailPause !== null || refused);
  if (!notice && !offer) return null;
  return (
    <div className={`flex flex-col gap-3 ${className}`}>
      {notice && step.emailPause && <AuthAlert error={step.emailPause} id={id} tone="warning" />}
      {offer && otherWays}
    </div>
  );
}

/** Under the code: how long it still works, or that it no longer does. */
export function CodeHint({ id, codeLeft }: { id: string; codeLeft: number }) {
  return (
    <p id={id} className="text-[11px] mt-1.5 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
      {codeLeft > 0
        ? `The code expires in ${lifeOf(Math.floor(codeLeft / 60))}. If it isn't in your inbox, check spam.`
        : "This code has expired."}
    </p>
  );
}

const LINK_BUTTON = "mt-1.5 p-0 bg-transparent border-0 cursor-pointer font-medium underline underline-offset-2 text-xs";

/** The one way out a refusal offers, inside its alert: a new code, starting again, or signing in. */
export function CodeErrorActions({
  step,
  error,
  resendsLeft,
  onResend,
  onBack,
  signInHref,
}: {
  step: CodeStep;
  error: AuthErrorCopy;
  resendsLeft: number;
  onResend: () => void;
  onBack: () => void;
  signInHref?: string;
}) {
  return (
    <>
      {error.action === "resend" && step.canResend && (
        <button type="button" onClick={onResend} className={LINK_BUTTON} style={{ color: "var(--orchestr-ink)" }}>
          Send a new code
        </button>
      )}
      {(error.action === "start_over" || (error.action === "resend" && resendsLeft === 0)) && (
        <button type="button" onClick={onBack} className={LINK_BUTTON} style={{ color: "var(--orchestr-ink)" }}>
          Start again
        </button>
      )}
      {error.action === "sign_in" && signInHref && (
        <Link href={signInHref} className="inline-block mt-1.5 font-medium underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
          Sign in instead
        </Link>
      )}
    </>
  );
}

/** The seconds from `now` until `ended` may start again, 0 once it may. */
export const endedWait = (ended: EndedCode, now: number): number =>
  ended.startAt === null ? 0 : Math.max(0, Math.ceil((ended.startAt - now) / 1000));

/** What an ended step says under its title: why, and when it may start again, given the `wait` left. */
export const endedBody = (ended: EndedCode, wait: number): string =>
  wait > 0 && !ended.final ? `${ended.body} You can start again in ${waitText(wait)}.` : ended.body;

/** A sign-up or reset no code can finish any more, heading first, saying when it may start again, or, when it can't, only the way back to sign in. */
export function EndedStep({
  ended,
  now,
  onBack,
  signInHref,
  backLabel = "Use a different email",
}: {
  ended: EndedCode;
  now: number;
  onBack: () => void;
  signInHref?: string;
  /** What the way back says while it can't start again yet, and, without `signInHref`, once it can't start again at all. */
  backLabel?: string;
}) {
  const wait = endedWait(ended, now);
  const subtitle = endedBody(ended, wait);
  if (ended.final) {
    return (
      <div>
        <AuthHeading title={ended.title} subtitle={subtitle} focus />
        {signInHref ? (
          <Button asChild variant="ai" className="w-full">
            <Link href={signInHref}>Back to sign in</Link>
          </Button>
        ) : (
          <Button type="button" variant="ai" className="w-full" onClick={onBack}>
            {backLabel}
          </Button>
        )}
      </div>
    );
  }
  if (ended.action === "sign_in" && signInHref) {
    return (
      <div>
        <AuthHeading title={ended.title} subtitle={subtitle} focus />
        <div className="flex flex-col items-center gap-2">
          <Button asChild variant="ai" className="w-full">
            <Link href={signInHref}>Sign in instead</Link>
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={onBack}>
            {backLabel}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div>
      <AuthHeading title={ended.title} subtitle={subtitle} focus />
      <Button type="button" variant="ai" className="w-full" onClick={onBack}>
        {wait > 0 ? backLabel : "Start again"}
      </Button>
    </div>
  );
}

/** Under the code: "Resend in 24s", then "Resend code", what was sent, and the way back, announced politely. */
export function ResendControls({
  step,
  resendsLeft,
  lastCode,
  busy,
  sending,
  onResend,
  onBack,
  backLabel = "Use a different email",
}: {
  step: CodeStep;
  resendsLeft: number;
  /** What to say once no more codes can be sent. */
  lastCode: string;
  busy: boolean;
  sending: boolean;
  onResend: () => void;
  onBack: () => void;
  backLabel?: string;
}) {
  const { wait, canResend, sent } = step;
  return (
    <>
      <div className="mt-4 flex flex-col items-center gap-1 text-xs" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {resendsLeft === 0 ? (
          <p className="m-0">{lastCode}</p>
        ) : canResend ? (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="text-xs"
            disabled={busy}
            focusableWhenDisabled
            pending={sending}
            onClick={onResend}
          >
            {sending ? "Sending a new code..." : "Resend code"}
          </Button>
        ) : (
          <p className="m-0 tabular-nums">{`Resend in ${wait < 60 ? `${wait}s` : waitText(wait)}`}</p>
        )}
        {sent && !canResend && (
          <p className="m-0" style={{ color: "var(--orchestr-success)" }}>
            New code sent. The one before it no longer works.
          </p>
        )}
        <Button type="button" variant="ghost" size="sm" className="mt-1" disabled={busy} focusableWhenDisabled onClick={onBack}>
          {backLabel}
        </Button>
      </div>
      <p className="sr-only" aria-live="polite">
        {canResend ? "You can ask for a new code now." : sent}
      </p>
    </>
  );
}

const digitsOf = (raw: string): string => raw.replace(/\D/g, "").slice(0, CODE_LENGTH);

/** One input for the whole code, drawn as six boxes: typing, pasting and a phone's one-time-code autofill all land in it. */
export function CodeInput({
  id,
  inputRef,
  value,
  onChange,
  onLetters,
  busy,
  invalid,
  describedBy,
}: {
  id: string;
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (digits: string) => void;
  /** Given what was typed or pasted when it holds a letter, in place of its digits; without it, letters are dropped. */
  onLetters?: (typed: string) => void;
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
        id={id}
        value={value}
        onChange={(e) => {
          const typed = e.target.value;
          if (onLetters && /[a-z]/i.test(typed)) onLetters(typed);
          else onChange(digitsOf(typed));
        }}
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

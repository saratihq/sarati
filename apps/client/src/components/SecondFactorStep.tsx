"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import * as api from "@/api/client";
import { resumeSession } from "@/api/session";
import { AuthHeading } from "@/components/AuthShell";
import { codeOf, EndedStep, useNow, type EndedCode } from "@/components/EmailedCode";
import { AuthAlert } from "@/components/LocalAuthForm";
import { SecondFactorField } from "@/components/SecondFactorField";
import { Button } from "@/components/ui/button";
import { authErrorOf, type AuthErrorCopy } from "@/lib/authErrors";
import { factorOf, factorReady, forgetSecondFactorStep, type FactorDraft, type KeptStep } from "@/lib/secondFactor";

const TITLE = "Two-step verification";
const FIELD_ID = "second-factor-code";
const HINT_ID = "second-factor-hint";
const ERROR_ID = "second-factor-error";

const EXPIRED: AuthErrorCopy = {
  title: "This sign-in has expired",
  body: "Its code step lasts 5 minutes. Sign in again to get a new one.",
  action: "start_over",
};

// These leave the step no code can finish, so it ends with the way back to sign in.
const ENDING: ReadonlySet<string> = new Set(["second_factor_expired", "two_step_paused", "account_deleted"]);

const NO_CODE: FactorDraft = { mode: "totp", value: "" };

/** How long the step still works, as a person reads it. */
function lifeLeft(seconds: number): string {
  if (seconds < 60) return "less than a minute";
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

function subtitleOf(door: KeptStep["door"], mode: FactorDraft["mode"]): string {
  const ask =
    mode === "totp" ? "the 6-digit code from your authenticator app" : "one of your backup codes — each one works once";
  return door === "reset" ? `Your new password is set. To finish signing in, enter ${ask}.` : `Enter ${ask}.`;
}

export interface SecondFactorStepProps {
  step: KeptStep;
  /** Taken up again after a reload, so a session its code may already have opened is looked for first. */
  restored?: boolean;
  /** Called once it signs in: with the grant, or null when it carried on in the session this browser's refresh cookie names. */
  onSignedIn: (grant: api.LocalSessionGrant | null) => void | Promise<void>;
  /** Back to sign in, the step forgotten, on this page. */
  onBack?: () => void;
  /** Where the way back goes, when it leaves this page. */
  backHref?: string;
}

/** A sign-in's second step for an account with two-step on: a code from its authenticator app, or a backup code, within 5 minutes. */
export function SecondFactorStep({ step, restored = false, onSignedIn, onBack, backHref }: SecondFactorStepProps) {
  const [checking, setChecking] = useState(restored);
  const [ended, setEnded] = useState<EndedCode | null>(null);
  const [draft, setDraft] = useState<FactorDraft>(NO_CODE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AuthErrorCopy | null>(null);
  const [now] = useNow();
  const inputRef = useRef<HTMLInputElement>(null);
  const looked = useRef(false);
  const left = Math.max(0, Math.ceil((step.expiresAt - now) / 1000));
  const lapsed = left === 0 && !busy && !checking;

  const end = (copy: AuthErrorCopy) => {
    forgetSecondFactorStep();
    setEnded({ ...copy, startAt: null, final: true });
  };

  // A code whose answer never reached this tab may already have opened the session; its refresh cookie says so.
  const signedInMeanwhile = async (): Promise<boolean> => {
    // The step's token opens with the id its session keeps once it passes.
    if ((await resumeSession(step.token.split(".")[0])) !== "held") return false;
    forgetSecondFactorStep();
    await onSignedIn(null);
    return true;
  };
  const lookFirst = useEffectEvent(async () => {
    if (!(await signedInMeanwhile())) setChecking(false);
  });

  useEffect(() => {
    if (!restored || looked.current) return;
    looked.current = true;
    void lookFirst();
  }, [restored]);

  useEffect(() => {
    if (lapsed) forgetSecondFactorStep();
  }, [lapsed]);

  const refused = async (err: unknown, tried: FactorDraft) => {
    const code = codeOf(err);
    if (code === "second_factor_expired" && (await signedInMeanwhile())) return;
    const copy = authErrorOf(err, undefined, "sign-in");
    setBusy(false);
    if (code !== undefined && (ENDING.has(code) || copy.action === "start_over")) return end(copy);
    setError(copy);
    if (code === "authenticator_unreadable") setDraft({ mode: "backup", value: "" });
    else if (code === "code_invalid") setDraft({ ...tried, value: "" });
    inputRef.current?.focus();
  };

  const submit = async (typed: FactorDraft) => {
    if (busy || ended || lapsed || !factorReady(typed)) return;
    setBusy(true);
    setError(null);
    try {
      await onSignedIn(await api.completeSecondFactor(step.token, factorOf(typed)));
    } catch (err) {
      await refused(err, typed);
    }
  };

  const back = () => {
    forgetSecondFactorStep();
    onBack?.();
  };

  const over = ended ?? (lapsed ? { ...EXPIRED, startAt: null, final: true } : null);
  if (over) {
    const backLabel = over.action === "start_over" ? "Sign in again" : "Back to sign in";
    return <EndedStep ended={over} now={now} onBack={back} signInHref={backHref} backLabel={backLabel} />;
  }

  if (checking) {
    return (
      <div>
        <AuthHeading title={TITLE} subtitle={subtitleOf(step.door, draft.mode)} focus />
        <p role="status" className="text-sm text-center m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
          Checking your sign-in...
        </p>
      </div>
    );
  }

  return (
    <div>
      <AuthHeading title={TITLE} subtitle={subtitleOf(step.door, draft.mode)} focus />
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(draft);
        }}
      >
        <div>
          <SecondFactorField
            id={FIELD_ID}
            inputRef={inputRef}
            draft={draft}
            onDraftChange={(next) => {
              setDraft(next);
              if (next.mode !== draft.mode) setError(null);
            }}
            onSubmit={(typed) => void submit(typed)}
            busy={busy}
            invalid={error !== null}
            describedBy={error ? `${ERROR_ID} ${HINT_ID}` : HINT_ID}
          />
          <p id={HINT_ID} aria-live="polite" className="text-[11px] mt-1.5 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {`This sign-in expires in ${lifeLeft(left)}.`}
          </p>
        </div>

        {error && <AuthAlert error={error} id={ERROR_ID} />}

        <Button type="submit" variant="ai" className="w-full" disabled={busy || !factorReady(draft)}>
          {busy && <Loader2 className="animate-spin" aria-hidden />}
          {busy ? "Checking code..." : "Continue"}
        </Button>
      </form>

      <div className="mt-4 flex flex-col items-center gap-1">
        {backHref ? (
          <Button asChild variant="ghost" size="sm">
            <Link href={backHref} onClick={forgetSecondFactorStep}>
              Back to sign in
            </Link>
          </Button>
        ) : (
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={back}>
            Back to sign in
          </Button>
        )}
      </div>
      <p className="text-center text-[11px] mt-4 m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {"Lost your authenticator and your backup codes? Ask whoever runs this Sarati to run "}
        <code className="font-mono">sarati-reset-two-step</code>
        {" for your account."}
      </p>
    </div>
  );
}

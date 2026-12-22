"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { motion } from "framer-motion";
import { Loader2 } from "lucide-react";
import * as api from "@/api/client";
import {
  CODE_LENGTH,
  CodeErrorActions,
  CodeHint,
  CodeInput,
  codeOf,
  EmailPauseNotice,
  endedBody,
  endedWait,
  endsOn,
  pendingFrom,
  ResendControls,
  stepCopyOf,
  useCodeStep,
  type CodeStepRules,
  type EndedCode,
  type PendingCode,
} from "@/components/EmailedCode";
import { AuthAlert } from "@/components/LocalAuthForm";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { Button } from "@/components/ui/button";
import { SETTINGS_INPUT } from "@/components/ui/settings-section";
import type { AuthErrorCopy } from "@/lib/authErrors";
import { profileCopyOf } from "@/lib/profileErrors";
import { resumeHref } from "@/lib/resumeFlag";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { useDialogKeys } from "@/lib/useDialogKeys";

/** The flag a confirm-it's-you round trip comes back to Settings → Profile with, to open this dialog again. */
export const CHANGE_EMAIL_FLAG = "change_email";

const ADDRESS_ID = "change-email-address";
const ADDRESS_ERROR_ID = "change-email-error";
const CODE_ID = "change-email-code";
const SENT_ID = "change-email-code-sent";
const HINT_ID = "change-email-code-hint";
const CODE_ERROR_ID = "change-email-code-error";
const PAUSED_ID = "change-email-paused";
const LABEL = "block text-xs mb-1.5 font-medium";
const MUTED = { color: "var(--orchestr-ink-muted)" } as const;

const EMAIL_CHANGE: CodeStepRules = {
  subject: "email change",
  lapsed: { title: "This change has expired", body: "Its codes can't be used any more.", action: "start_over" },
  explain: profileCopyOf,
  // A change no code can finish any more: another account took the address, the instance stopped sending mail, or its guesses or time are spent.
  ends: endsOn("email_taken", "email_change_unavailable"),
  final: (err) => codeOf(err) === "email_change_unavailable",
  send: api.resendEmailChange,
};

const CONFIRM_COPY: Record<string, AuthErrorCopy> = {
  email_taken: {
    title: "Another account has confirmed this address",
    body: "So this one can't. You can change this account's email instead.",
    action: "none",
  },
  email_change_unavailable: {
    title: "This Sarati can't send email",
    body: "Confirming your email needs it to. Ask whoever runs this Sarati to set up email.",
    action: "none",
  },
};

const EMAIL_CONFIRM: CodeStepRules = {
  ...EMAIL_CHANGE,
  subject: "confirmation",
  lapsed: { title: "This code has expired", body: "Its codes can't be used any more.", action: "start_over" },
  explain: (err) => {
    const code = codeOf(err);
    return code !== undefined && Object.hasOwn(CONFIRM_COPY, code) ? CONFIRM_COPY[code] : profileCopyOf(err);
  },
  final: (err) => codeOf(err) === "email_change_unavailable" || codeOf(err) === "email_taken",
};

/** What the dialog says and sends for a change, or for confirming the address the account has. */
interface Mode {
  title: string;
  reverify: string;
  rules: CodeStepRules;
  submit: string;
  lastCode: string;
  /** The way on while the address waits for another code: another address, or none, which closes. */
  whileWaiting: string | null;
}

const CHANGE_MODE: Mode = {
  title: "Change your email",
  reverify: "Changing your email needs you to confirm it's you.",
  rules: EMAIL_CHANGE,
  submit: "Change email",
  lastCode: "That was the last code for this change.",
  whileWaiting: "Use a different email",
};

const CONFIRM_MODE: Mode = {
  title: "Confirm your email",
  reverify: "Confirming your email needs you to confirm it's you.",
  rules: EMAIL_CONFIRM,
  submit: "Confirm email",
  lastCode: "That was the last code for now.",
  whileWaiting: null,
};

type Busy = "send" | "verify" | "resend" | null;

const CANT_CHANGE_HERE: readonly (string | undefined)[] = ["email_change_unavailable", "email_follows_provider"];

const CLOSES = { label: "Close", closes: true } as const;

// The way on from a code step no code can finish: closing once none can start, else starting again, or while its address waits, the mode's way on.
function endedWay(ended: EndedCode, wait: number, mode: Mode): { label: string; closes: boolean } {
  if (ended.final) return CLOSES;
  if (wait === 0) return { label: "Start again", closes: false };
  return mode.whileWaiting === null ? CLOSES : { label: mode.whileWaiting, closes: false };
}

interface ChangeEmailDialogProps {
  open: boolean;
  /** Confirm this address, the account's own, instead of changing it; `returnTo` is where a confirm-it's-you round trip comes back to. */
  confirming?: { email: string; returnTo: string };
  /** Called with the address the account signs in with now. */
  onChanged: (email: string) => void;
  onClose: () => void;
  /** Called as it closes once it learned this account can't change its email here. */
  onUnavailable: () => void;
  /** Where focus goes on close. */
  returnFocusTo: RefObject<HTMLElement | null>;
}

/** Settings → Profile → Change email: the new address, confirming it's you if the sign-in isn't recent, then the code sent there; or Confirm, the same code sent to the address the account has. */
export function ChangeEmailDialog({ open, ...body }: ChangeEmailDialogProps) {
  // Its state mounts fresh on every open.
  if (!open) return null;
  return <ChangeEmailBody {...body} />;
}

function ChangeEmailBody({ confirming, onChanged, onClose, onUnavailable, returnFocusTo }: Omit<ChangeEmailDialogProps, "open">) {
  const mode = confirming ? CONFIRM_MODE : CHANGE_MODE;
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<PendingCode | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<AuthErrorCopy | null>(null);
  const [reverifying, setReverifying] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  const unavailable = useRef(false);
  const titleId = useId();

  useEffect(() => () => returnFocusTo.current?.focus(), [returnFocusTo]);

  useEffect(() => {
    if (!pending) (confirming ? sendRef : addressRef).current?.focus();
  }, [pending, confirming]);

  const close = () => {
    if (busy !== null || reverifying) return;
    onClose();
    if (unavailable.current || pending?.ended?.final) onUnavailable();
  };
  useDialogKeys(dialogRef, close);

  const send = async () => {
    const address = confirming ? confirming.email : draft.trim();
    if (!address || busy !== null) return;
    setBusy("send");
    setError(null);
    try {
      setPending(pendingFrom(await api.requestEmailChange(address), address));
    } catch (err) {
      const code = codeOf(err);
      if (code === "reauth_required") {
        setReverifying(true);
      } else {
        unavailable.current ||= CANT_CHANGE_HERE.includes(code);
        setError(stepCopyOf(mode.rules, err));
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div
        className="fixed inset-0 z-[300] flex items-center justify-center"
        style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(4px)" }}
        onClick={close}
      >
        <motion.div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.15 }}
          className="rounded-2xl p-6 max-w-[400px] w-full mx-4 max-h-[calc(100dvh-2rem)] overflow-y-auto max-[560px]:p-5"
          style={{
            background: "var(--orchestr-surface-raised)",
            border: "1px solid var(--orchestr-line-strong)",
            boxShadow: "0 16px 48px rgba(0,0,0,0.6)",
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <h2 id={titleId} className="text-[15px] font-semibold m-0 mb-2" style={{ color: "var(--orchestr-ink)" }}>
            {mode.title}
          </h2>
          {pending ? (
            <CodeStep
              pending={pending}
              onPendingChange={setPending}
              busy={busy}
              setBusy={setBusy}
              mode={mode}
              onChanged={onChanged}
              onBack={() => setPending(null)}
              onClose={close}
            />
          ) : confirming ? (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <p className="text-[13px] m-0 leading-relaxed" style={MUTED}>
                {"We'll send a code to "}
                <span className="font-medium break-words" style={{ color: "var(--orchestr-ink)" }}>
                  {confirming.email}
                </span>
                {"."}
              </p>
              {error && <AuthAlert error={error} id={ADDRESS_ERROR_ID} />}
              <div className="flex flex-col items-center gap-2">
                <Button ref={sendRef} type="submit" variant="ai" className="w-full" pending={busy === "send"}>
                  {busy === "send" && <Loader2 className="animate-spin" aria-hidden />}
                  {busy === "send" ? "Sending code..." : "Send code"}
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={busy !== null} focusableWhenDisabled onClick={close}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <p className="text-[13px] m-0 leading-relaxed" style={MUTED}>
                We&apos;ll send a code to the new address. Your email changes once you enter it.
              </p>
              <div>
                <label htmlFor={ADDRESS_ID} className={LABEL} style={MUTED}>
                  New email
                </label>
                <input
                  ref={addressRef}
                  id={ADDRESS_ID}
                  type="email"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  readOnly={busy !== null}
                  required
                  autoComplete="email"
                  spellCheck={false}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? ADDRESS_ERROR_ID : undefined}
                  className={SETTINGS_INPUT}
                  placeholder="name@example.com"
                />
              </div>
              {error && <AuthAlert error={error} id={ADDRESS_ERROR_ID} />}
              <div className="flex flex-col items-center gap-2">
                <Button type="submit" variant="ai" className="w-full" disabled={!draft.trim()} pending={busy === "send"}>
                  {busy === "send" && <Loader2 className="animate-spin" aria-hidden />}
                  {busy === "send" ? "Sending code..." : "Send code"}
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={busy !== null} focusableWhenDisabled onClick={close}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </motion.div>
      </div>
      <ReverifyDialog
        open={reverifying}
        why={mode.reverify}
        returnTo={confirming?.returnTo ?? resumeHref(SETTINGS_PAGE.profile, CHANGE_EMAIL_FLAG)}
        onConfirmed={() => {
          setReverifying(false);
          void send();
        }}
        onCancel={() => setReverifying(false)}
        returnFocusTo={() => (confirming ? sendRef : addressRef).current}
      />
    </>
  );
}

interface CodeStepProps {
  pending: PendingCode;
  onPendingChange: (pending: PendingCode) => void;
  busy: Busy;
  setBusy: (busy: Busy) => void;
  mode: Mode;
  onChanged: (email: string) => void;
  onBack: () => void;
  onClose: () => void;
}

/** The code sent to the address, sending it again after its countdown, and Back to the address. */
function CodeStep({ pending, onPendingChange, busy, setBusy, mode, onChanged, onBack, onClose }: CodeStepProps) {
  const [code, setCode] = useState("");
  const codeRef = useRef<HTMLInputElement>(null);
  const endedRef = useRef<HTMLButtonElement>(null);
  const step = useCodeStep(pending, onPendingChange, mode.rules);
  const { error } = step;
  const { ended } = pending;

  useLayoutEffect(() => {
    (ended ? endedRef.current : codeRef.current)?.focus();
  }, [ended]);

  const verify = async (digits: string) => {
    if (digits.length !== CODE_LENGTH || busy !== null) return;
    setBusy("verify");
    step.clear();
    try {
      const { email } = await api.verifyEmailChange(pending.challengeId, digits);
      setBusy(null);
      onChanged(email);
    } catch (err) {
      step.refused(err, "verify");
      setCode("");
      setBusy(null);
    }
  };

  const resend = async () => {
    if (busy !== null) return;
    setBusy("resend");
    if (await step.resend()) setCode("");
    setBusy(null);
    codeRef.current?.focus();
  };

  if (ended) {
    const wait = endedWait(ended, step.now);
    const way = endedWay(ended, wait, mode);
    return (
      <div className="flex flex-col gap-4 mt-4">
        <AuthAlert error={{ ...ended, body: endedBody(ended, wait) }} id={CODE_ERROR_ID} />
        <Button ref={endedRef} type="button" variant="ai" className="w-full" onClick={way.closes ? onClose : onBack}>
          {way.label}
        </Button>
      </div>
    );
  }

  return (
    <>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void verify(code);
        }}
      >
        <p id={SENT_ID} className="text-[13px] m-0 leading-relaxed" style={MUTED}>
          {"Enter the 6-digit code we sent to "}
          <span className="block font-medium break-words" style={{ color: "var(--orchestr-ink)" }}>
            {pending.email}
          </span>
        </p>
        <EmailPauseNotice step={step} id={PAUSED_ID} className="" />
        <div>
          <label htmlFor={CODE_ID} className={LABEL} style={MUTED}>
            Verification code
          </label>
          <CodeInput
            id={CODE_ID}
            inputRef={codeRef}
            value={code}
            onChange={(digits) => {
              setCode(digits);
              if (digits.length === CODE_LENGTH) void verify(digits);
            }}
            busy={busy !== null}
            invalid={error !== null}
            describedBy={[SENT_ID, error ? CODE_ERROR_ID : HINT_ID].join(" ")}
          />
          <CodeHint id={HINT_ID} codeLeft={step.codeLeft} />
        </div>
        {error && (
          <AuthAlert error={error} id={CODE_ERROR_ID}>
            <CodeErrorActions
              step={step}
              error={error}
              resendsLeft={pending.resendsLeft}
              onResend={() => void resend()}
              onBack={onBack}
            />
          </AuthAlert>
        )}
        <Button
          type="submit"
          variant="ai"
          className="w-full"
          disabled={code.length !== CODE_LENGTH || busy === "resend"}
          focusableWhenDisabled
          pending={busy === "verify"}
        >
          {busy === "verify" && <Loader2 className="animate-spin" aria-hidden />}
          {busy === "verify" ? "Checking code..." : mode.submit}
        </Button>
      </form>
      <ResendControls
        step={step}
        resendsLeft={pending.resendsLeft}
        lastCode={mode.lastCode}
        busy={busy !== null}
        sending={busy === "resend"}
        onResend={() => void resend()}
        onBack={onBack}
        backLabel="Back"
      />
    </>
  );
}

"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import { Check, Copy, Loader2 } from "lucide-react";
import * as api from "@/api/client";
import { BackupCodes } from "@/components/BackupCodes";
import { CodeInput, codeOf } from "@/components/EmailedCode";
import { AuthAlert } from "@/components/LocalAuthForm";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { Button } from "@/components/ui/button";
import { authErrorOf, type AuthErrorCopy } from "@/lib/authErrors";
import { TOTP_LENGTH } from "@/lib/secondFactor";
import { toast } from "@/lib/toast";
import { useDialogKeys } from "@/lib/useDialogKeys";

const QR_PLACEHOLDER = 228;

const QrCode = dynamic(() => import("@/components/QrCode"), {
  ssr: false,
  loading: () => (
    <div
      role="status"
      aria-label="Drawing the QR code"
      className="animate-pulse rounded-md"
      style={{ width: QR_PLACEHOLDER, height: QR_PLACEHOLDER, background: "var(--orchestr-accent-tint)" }}
    />
  ),
});

const CODE_ID = "two-step-setup-code";
const ERROR_ID = "two-step-setup-error";
const MUTED = { color: "var(--orchestr-ink-muted)" } as const;

const SET_UP_LAPSED: AuthErrorCopy = {
  title: "This set-up has expired",
  body: "A set-up lasts 30 minutes. Start again for a new QR code.",
  action: "start_over",
};

// A modal card: Escape and a click outside call `onDismiss` when there is one; focus goes back as it closes.
function TwoStepDialogFrame({
  title,
  onDismiss,
  returnFocusTo,
  children,
}: {
  title: string;
  onDismiss?: () => void;
  returnFocusTo?: () => HTMLElement | null | undefined;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const dismiss = () => onDismiss?.();
  useDialogKeys(dialogRef, dismiss);
  const [opener] = useState(() => document.activeElement as HTMLElement | null);

  useEffect(() => {
    if (!dialogRef.current?.contains(document.activeElement)) dialogRef.current?.focus();
    return () => (returnFocusTo?.() ?? opener)?.focus?.();
  }, [opener, returnFocusTo]);

  return (
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(4px)" }}
      onClick={dismiss}
    >
      <motion.div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.15 }}
        className="rounded-2xl p-6 max-w-[420px] w-full mx-4 max-h-[calc(100dvh-2rem)] overflow-y-auto outline-none max-[560px]:p-5"
        style={{
          background: "var(--orchestr-surface-raised)",
          border: "1px solid var(--orchestr-line-strong)",
          boxShadow: "0 16px 48px rgba(0,0,0,0.6)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id={titleId} className="text-[15px] font-semibold m-0 mb-2" style={{ color: "var(--orchestr-ink)" }}>
          {title}
        </h2>
        {children}
      </motion.div>
    </div>
  );
}

/** Backup codes just made, in a dialog only Done closes, since they are never shown again. */
export function BackupCodesDialog({
  title,
  codes,
  onDone,
  returnFocusTo,
}: {
  title: string;
  codes: readonly string[];
  onDone: () => void;
  returnFocusTo?: () => HTMLElement | null | undefined;
}) {
  return (
    <TwoStepDialogFrame title={title} returnFocusTo={returnFocusTo}>
      <BackupCodes codes={codes} />
      <Button variant="ai" className="w-full mt-5" onClick={onDone}>
        Done
      </Button>
    </TwoStepDialogFrame>
  );
}

const grouped = (secret: string): string => secret.match(/.{1,4}/g)?.join(" ") ?? secret;

function SetupKey({ secret }: { secret: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Copy failed — select the key and copy it manually");
    }
  };
  return (
    <div>
      <p className="text-xs m-0 mb-1.5" style={MUTED}>
        Can&apos;t scan it? Enter this key in the app instead.
      </p>
      <div className="flex items-center gap-2">
        <code
          aria-label="Setup key"
          className="flex-1 min-w-0 text-xs font-mono break-words rounded-lg px-2.5 py-2 select-all"
          style={{ background: "var(--orchestr-field)", color: "var(--orchestr-ink)", border: "1px solid var(--orchestr-line)" }}
        >
          {grouped(secret)}
        </code>
        <Button variant="secondary" size="sm" aria-label={copied ? "Key copied" : "Copy the key"} onClick={() => void copy()}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

export interface TwoStepSetupDialogProps {
  setUp: api.TwoStepSetUp;
  /** Begin a new set-up, for one that lapsed. */
  onRestart: () => void;
  /** Called with its backup codes' arrival, once two-step is on. */
  onTurnedOn: () => void;
  /** Called on Cancel before it turns on, and on Done after. */
  onClose: () => void;
  /** Where a confirm-it's-you round trip comes back to. */
  returnTo: string;
  returnFocusTo?: () => HTMLElement | null | undefined;
}

/** Settings → Security → Two-step verification → Set up: the QR code and its key, the app's first code, then the backup codes, shown once. */
export function TwoStepSetupDialog({ setUp, onRestart, onTurnedOn, onClose, returnTo, returnFocusTo }: TwoStepSetupDialogProps) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AuthErrorCopy | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [reverifying, setReverifying] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const waiting = useRef<string | null>(null);

  const confirm = async (digits: string) => {
    if (digits.length !== TOTP_LENGTH || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { backup_codes } = await api.confirmTwoStep(digits);
      setCodes(backup_codes);
      onTurnedOn();
    } catch (err) {
      const refused = codeOf(err);
      if (refused === "reauth_required") {
        waiting.current = digits;
        setReverifying(true);
      } else {
        setError(refused === "two_step_off" ? SET_UP_LAPSED : authErrorOf(err));
        if (refused === "code_invalid") setCode("");
      }
    }
    setBusy(false);
    codeRef.current?.focus();
  };

  if (codes) {
    return <BackupCodesDialog title="Save your backup codes" codes={codes} onDone={onClose} returnFocusTo={returnFocusTo} />;
  }

  return (
    <>
      <TwoStepDialogFrame
        title="Set up two-step verification"
        onDismiss={() => !busy && !reverifying && onClose()}
        returnFocusTo={returnFocusTo}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void confirm(code);
          }}
        >
          <p className="text-[13px] m-0 leading-relaxed" style={MUTED}>
            Scan this QR code with an authenticator app, then enter the 6-digit code it shows.
          </p>
          <div className="flex justify-center">
            <QrCode text={setUp.otpauth_uri} label="QR code for your authenticator app" />
          </div>
          <SetupKey secret={setUp.secret} />
          <div>
            <label htmlFor={CODE_ID} className="block text-xs mb-1.5 font-medium" style={MUTED}>
              Code from the app
            </label>
            <CodeInput
              id={CODE_ID}
              inputRef={codeRef}
              value={code}
              onChange={(digits) => {
                setCode(digits);
                if (digits.length === TOTP_LENGTH) void confirm(digits);
              }}
              busy={busy}
              invalid={error !== null}
              describedBy={error ? ERROR_ID : ""}
            />
          </div>
          {error && (
            <AuthAlert error={error} id={ERROR_ID}>
              {error.action === "start_over" && (
                <button
                  type="button"
                  onClick={onRestart}
                  className="mt-1.5 p-0 bg-transparent border-0 cursor-pointer font-medium underline underline-offset-2 text-xs"
                  style={{ color: "var(--orchestr-ink)" }}
                >
                  Start again
                </button>
              )}
            </AuthAlert>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="ai" size="sm" disabled={busy || code.length !== TOTP_LENGTH}>
              {busy && <Loader2 className="animate-spin" aria-hidden />}
              {busy ? "Turning on..." : "Turn on"}
            </Button>
          </div>
        </form>
      </TwoStepDialogFrame>
      <ReverifyDialog
        open={reverifying}
        why="Turning on two-step verification needs you to confirm it's you."
        returnTo={returnTo}
        onConfirmed={() => {
          setReverifying(false);
          const digits = waiting.current;
          waiting.current = null;
          if (digits) void confirm(digits);
        }}
        onCancel={() => setReverifying(false)}
        returnFocusTo={() => codeRef.current}
      />
    </>
  );
}

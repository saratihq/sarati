"use client";

import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import { focusContainer } from "@/lib/focusReturn";
import { useDialogKeys } from "@/lib/useDialogKeys";
import { DialogActions, type DialogAlt } from "./dialog-actions";

const LEAD_TONE = {
  accent: { background: "var(--orchestr-accent-tint)", color: "var(--orchestr-accent)" },
  warning: { background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" },
} as const;

const OPENED_IN = 'section, header, main, [role="dialog"], [role="alertdialog"]';

interface ConfirmDialogProps {
  open: boolean;
  /** Short heading. Defaults to "Are you sure?". */
  title?: string;
  /** What's about to happen, in plain words. */
  message: ReactNode;
  /** A mark above the title, tinted by what the dialog is about. */
  lead?: { icon: ReactNode; tone: keyof typeof LEAD_TONE };
  /** Announced as an alert: it interrupts what you were doing. */
  alert?: boolean;
  /** False when one of its buttons is the only way out: Escape and the backdrop do nothing. */
  dismissible?: boolean;
  /** What it started is running: every button holds, and Escape and the backdrop do nothing. */
  busy?: boolean;
  /** Extra consequence line, rendered in danger color (e.g. "This cannot be undone."). */
  consequence?: string;
  /** What the message refers to, when it is a list (rendered under it). */
  children?: ReactNode;
  /** Where focus goes on close, when the control that opened it is gone. Defaults to the element focused at open, else the section it is in. */
  returnFocusTo?: () => HTMLElement | null | undefined;
  /** Require the user to type this exact string to enable the confirm CTA (destructive ops). */
  nameEcho?: string;
  /** Whether what was typed matches nameEcho; defaults to the exact string. */
  echoMatches?: (typed: string) => boolean;
  confirmLabel?: string;
  /** A mark shown before the confirm label, e.g. the provider it continues with. */
  confirmIcon?: ReactNode;
  /** Label for the cancel CTA (e.g. "Keep editing"). Defaults to "Cancel"; null for none, leaving Escape and the backdrop. */
  cancelLabel?: string | null;
  /** Solid-danger confirm CTA, else brand blue. Implied when nameEcho is set. */
  destructive?: boolean;
  /** Holds the confirm CTA off, e.g. while what it sends is still being typed or sent. */
  confirmDisabled?: boolean;
  /** Optional third way out (e.g. "Discard my changes"), rendered left of the CTA pair. */
  alt?: DialogAlt;
  /** Called with what was typed into the name echo ("" without one). */
  onConfirm: (typed: string) => void;
  onCancel: () => void;
}

/** THE confirm dialog: blur backdrop, Escape/backdrop cancel unless held, Tab kept inside, optional type-the-name gate that Enter submits. */
export function ConfirmDialog(props: ConfirmDialogProps) {
  // Body is a separate component so its state mounts fresh on every open.
  if (!props.open) return null;
  return <ConfirmDialogBody {...props} />;
}

function ConfirmDialogBody({
  title = "Are you sure?",
  message,
  lead,
  alert = false,
  dismissible = true,
  busy = false,
  consequence,
  children,
  returnFocusTo,
  nameEcho,
  echoMatches = (typed) => typed === nameEcho,
  confirmLabel = "Confirm",
  confirmIcon,
  cancelLabel = "Cancel",
  destructive = false,
  confirmDisabled = false,
  alt,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const [echo, setEcho] = useState("");
  const messageId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  const dismiss = () => {
    if (dismissible && !busy) onCancel();
  };
  useDialogKeys(dialogRef, dismiss);

  // Read as it first renders, before a field inside autofocuses itself.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const [openedIn] = useState(() => opener?.closest<HTMLElement>(OPENED_IN) ?? null);

  const isDestructive = destructive || Boolean(nameEcho);
  const confirmBlocked = confirmDisabled || (Boolean(nameEcho) && !echoMatches(echo));

  const handBack = useEffectEvent(() => {
    const back = returnFocusTo?.() ?? opener;
    back?.focus?.();
    if (back && document.activeElement !== back && openedIn?.isConnected) focusContainer(openedIn);
  });

  useEffect(() => {
    // A field inside (the name echo, or one passed as children) may have taken focus already; a held-off confirm can't.
    if (!dialogRef.current?.contains(document.activeElement)) {
      (confirmRef.current?.disabled ? dialogRef.current : confirmRef.current)?.focus();
    }
    return () => handBack();
  }, []);

  useEffect(() => {
    if (!confirmBlocked && document.activeElement === dialogRef.current) confirmRef.current?.focus();
  }, [confirmBlocked]);
  const confirm = () => {
    if (!confirmBlocked && !busy) onConfirm(echo);
  };

  return (
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(4px)" }}
      onClick={dismiss}
    >
      <motion.div
        ref={dialogRef}
        role={alert ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-label={title}
        aria-describedby={messageId}
        tabIndex={-1}
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.15 }}
        className="rounded-2xl p-6 max-w-[400px] w-full mx-4 outline-none"
        style={{
          background: "var(--orchestr-surface-raised)",
          border: "1px solid var(--orchestr-line-strong)",
          boxShadow: "0 16px 48px rgba(0,0,0,0.6)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {lead && (
          <span className="grid place-items-center w-9 h-9 rounded-lg mb-3" style={LEAD_TONE[lead.tone]} aria-hidden>
            {lead.icon}
          </span>
        )}
        <h2 className="text-[15px] font-semibold m-0 mb-2" style={{ color: "var(--orchestr-ink)" }}>
          {title}
        </h2>
        <p id={messageId} className="text-[13px] m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
          {message}
        </p>
        {children}
        {consequence && (
          <p className="text-xs mt-2 m-0 font-medium" style={{ color: "var(--orchestr-danger)" }}>
            {consequence}
          </p>
        )}
        {nameEcho && (
          <div className="mt-4">
            <label className="block text-xs mb-1.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
              Type{" "}
              <span className="font-semibold" style={{ color: "var(--orchestr-ink)" }}>
                {nameEcho}
              </span>{" "}
              to confirm
            </label>
            <input
              value={echo}
              onChange={(e) => setEcho(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                confirm();
              }}
              autoFocus
              className="w-full py-2 px-3 rounded-lg text-sm outline-none"
              style={{
                background: "var(--orchestr-accent-tint)",
                border: "1px solid var(--orchestr-line)",
                color: "var(--orchestr-ink)",
              }}
              placeholder={nameEcho}
            />
          </div>
        )}
        <DialogActions
          className="mt-5"
          confirmRef={confirmRef}
          confirmLabel={confirmLabel}
          confirmIcon={confirmIcon}
          confirmDisabled={confirmBlocked}
          destructive={isDestructive}
          onConfirm={confirm}
          cancelLabel={cancelLabel}
          onCancel={onCancel}
          alt={alt}
          busy={busy}
        />
      </motion.div>
    </div>
  );
}
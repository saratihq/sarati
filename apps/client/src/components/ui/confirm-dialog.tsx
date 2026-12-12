"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import { Button } from "./button";

interface ConfirmDialogProps {
  open: boolean;
  /** Short heading. Defaults to "Are you sure?". */
  title?: string;
  /** What's about to happen, in plain words. */
  message: string;
  /** Extra consequence line, rendered in danger color (e.g. "This cannot be undone."). */
  consequence?: string;
  /** What the message refers to, when it is a list (rendered under it). */
  children?: ReactNode;
  /** Where focus goes on close, when the control that opened it is gone. Defaults to the element focused at open. */
  returnFocusTo?: () => HTMLElement | null | undefined;
  /** Require the user to type this exact string to enable the confirm CTA (destructive ops). */
  nameEcho?: string;
  /** Whether what was typed matches nameEcho; defaults to the exact string. */
  echoMatches?: (typed: string) => boolean;
  confirmLabel?: string;
  /** A mark shown before the confirm label, e.g. the provider it continues with. */
  confirmIcon?: ReactNode;
  /** Label for the cancel CTA (e.g. "Keep editing"). Defaults to "Cancel". */
  cancelLabel?: string;
  /** Solid-danger confirm CTA. Implied when nameEcho is set. */
  destructive?: boolean;
  /** Holds the confirm CTA off, e.g. while what it sends is still being typed or sent. */
  confirmDisabled?: boolean;
  /** Optional third way out (e.g. "Save & leave"), rendered left of the CTA pair. */
  alt?: { label: string; onClick: () => void };
  /** Called with what was typed into the name echo ("" without one). */
  onConfirm: (typed: string) => void;
  onCancel: () => void;
}

/** THE confirm dialog: blur backdrop, Escape/backdrop cancel, optional type-the-name gate that Enter submits. */
export function ConfirmDialog(props: ConfirmDialogProps) {
  // Body is a separate component so its state mounts fresh on every open.
  if (!props.open) return null;
  return <ConfirmDialogBody {...props} />;
}

function ConfirmDialogBody({
  title = "Are you sure?",
  message,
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
  const dialogRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onCancel();
        return;
      }
      // Trap Tab within the dialog so focus can't reach the controls behind the backdrop.
      if (e.key !== "Tab" || !dialogRef.current) return;
      const focusables = dialogRef.current.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === dialogRef.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  // Read as it first renders, before a field inside autofocuses itself.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);

  const isDestructive = destructive || Boolean(nameEcho);
  const confirmBlocked = confirmDisabled || (Boolean(nameEcho) && !echoMatches(echo));

  useEffect(() => {
    // A field inside (the name echo, or one passed as children) may have taken focus already; a held-off confirm can't.
    if (!dialogRef.current?.contains(document.activeElement)) {
      (confirmRef.current?.disabled ? dialogRef.current : confirmRef.current)?.focus();
    }
    return () => (returnFocusTo?.() ?? opener)?.focus?.();
  }, [opener, returnFocusTo]);

  useEffect(() => {
    if (!confirmBlocked && document.activeElement === dialogRef.current) confirmRef.current?.focus();
  }, [confirmBlocked]);
  const confirm = () => {
    if (!confirmBlocked) onConfirm(echo);
  };

  return (
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(4px)" }}
      onClick={onCancel}
    >
      <motion.div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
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
        <h2 className="text-[15px] font-semibold m-0 mb-2" style={{ color: "var(--orchestr-ink)" }}>
          {title}
        </h2>
        <p className="text-[13px] m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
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
        <div className="flex justify-end gap-2 mt-5">
          {alt && (
            <Button variant="secondary" size="sm" className="mr-auto" onClick={alt.onClick}>
              {alt.label}
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            ref={confirmRef}
            variant={isDestructive ? "destructiveSolid" : "default"}
            size="sm"
            disabled={confirmBlocked}
            onClick={confirm}
          >
            {confirmIcon}
            {confirmLabel}
          </Button>
        </div>
      </motion.div>
    </div>
  );
}
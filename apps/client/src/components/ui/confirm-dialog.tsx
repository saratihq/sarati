"use client";

import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import { rememberOpener, RING } from "@/lib/focusReturn";
import { useDialogKeys } from "@/lib/useDialogKeys";
import { usePlaceHeld } from "@/lib/usePlaceHeld";
import { DialogActions, type DialogAlt } from "./dialog-actions";

const LEAD_TONE = {
  accent: { background: "var(--orchestr-accent-tint)", color: "var(--orchestr-accent)" },
  warning: { background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" },
  success: { background: "var(--orchestr-success-tint)", color: "var(--orchestr-success)" },
} as const;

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
  /** Why what it confirms can't be done now, kept in view above its buttons. */
  refusal?: ReactNode;
  /** What the message refers to, when it is a list (rendered under it). */
  children?: ReactNode;
  /** Names what it shows at length, like a diff: the dialog widens, and `children` scroll between its heading and buttons as a region of that name the keyboard reaches. */
  wide?: string;
  /** Its contents change while it is open: it grows upwards once it can be confirmed, as far as the window has room, so its buttons stay where they are. */
  growsUp?: boolean;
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
  /** Solid-danger confirm CTA, else brand blue; focus lands on a field inside that took it, else on Cancel, else on the dialog, so Enter alone never destroys. Implied when nameEcho is set. */
  destructive?: boolean;
  /** Focus lands on Cancel without the danger colour, for what is meant but can't be undone. */
  landOnCancel?: boolean;
  /** Holds the confirm CTA off, e.g. while what it sends is still being typed or sent. */
  confirmDisabled?: boolean;
  /** Optional third way out (e.g. "Discard my changes"), rendered left of the CTA pair. */
  alt?: DialogAlt;
  /** Called with what was typed into the name echo ("" without one). */
  onConfirm: (typed: string) => void;
  onCancel: () => void;
}

// A field inside (the name echo, or one passed as children) may have taken focus already; a held-off confirm can't.
function insideOf(dialog: HTMLElement | null): HTMLElement | null {
  const focused = document.activeElement;
  return focused instanceof HTMLElement && dialog?.contains(focused) ? focused : null;
}

/** Whether the element the returned ref is on has more than it shows, as the window and what is in it change. It opens at its top, wherever a field in it that took the focus is. */
function useScrolls(): [boolean, (element: HTMLElement | null) => void] {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    if (!box) return;
    void box.scrollTo({ top: 0 });
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setScrolls(box.scrollHeight > box.clientHeight));
    observer.observe(box);
    return () => observer.disconnect();
  }, [box]);
  return [scrolls, setBox];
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
  refusal,
  children,
  wide,
  growsUp = false,
  returnFocusTo,
  nameEcho,
  echoMatches = (typed) => typed === nameEcho,
  confirmLabel = "Confirm",
  confirmIcon,
  cancelLabel = "Cancel",
  destructive = false,
  landOnCancel = false,
  confirmDisabled = false,
  alt,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const [echo, setEcho] = useState("");
  const messageId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const landed = useRef<HTMLElement | null>(null);
  const consequenceRef = useRef<HTMLParagraphElement>(null);
  const wasBusy = useRef(busy);
  const keptOffConfirm = useRef(false);
  const [scrolls, bodyRef] = useScrolls();

  const dismiss = () => {
    if (dismissible && !busy) onCancel();
  };
  useDialogKeys(dialogRef, dismiss);
  usePlaceHeld(dialogRef);

  // Read as it first renders, before a field inside autofocuses itself.
  const [focusOpener] = useState(rememberOpener);

  const isDestructive = destructive || Boolean(nameEcho);
  const keepsOffConfirm = isDestructive || landOnCancel;
  const confirmBlocked = confirmDisabled || (Boolean(nameEcho) && !echoMatches(echo));

  const handBack = useEffectEvent(() => focusOpener(returnFocusTo?.()));

  const land = useEffectEvent(() => {
    // Kept from the first run: StrictMode's rehearsal hands focus back before running it again.
    landed.current ??=
      insideOf(dialogRef.current) ?? (keepsOffConfirm ? (cancelRef.current ?? dialogRef.current) : null) ?? (confirmRef.current?.disabled ? dialogRef.current : confirmRef.current);
    landed.current?.focus(landed.current === dialogRef.current ? undefined : RING);
  });

  useEffect(() => {
    land();
    return () => handBack();
  }, []);

  useEffect(() => {
    const focused = document.activeElement;
    if (confirmBlocked && (focused === confirmRef.current || focused === document.body)) dialogRef.current?.focus();
    // The Cancel it landed on may have gone, once there is nothing left to destroy.
    const fromCancel = keptOffConfirm.current && focused === document.body;
    if (!confirmBlocked && !keepsOffConfirm && (focused === dialogRef.current || fromCancel)) confirmRef.current?.focus(RING);
    keptOffConfirm.current = keepsOffConfirm;
  }, [confirmBlocked, keepsOffConfirm]);

  // Still open once what it started ended: it failed, and why may stand below what a low window shows.
  useEffect(() => {
    if (wasBusy.current && !busy) (dialogRef.current?.querySelector('[role="alert"]') ?? consequenceRef.current)?.scrollIntoView({ block: "nearest" });
    wasBusy.current = busy;
  }, [busy]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (growsUp && !confirmBlocked && dialog) dialog.style.translate = `0 clamp(1rem - 50dvh + 50%, (${dialog.offsetHeight}px - 100%) / 2, 50dvh - 1rem - 50%)`;
  }, [growsUp, confirmBlocked]);

  const confirm = () => {
    if (!confirmBlocked && !busy) onConfirm(echo);
  };

  const says = (
    <p id={messageId} className="text-[13px] m-0 leading-relaxed break-words" style={{ color: "var(--orchestr-ink-muted)" }}>
      {message}
    </p>
  );
  const asks = (
    <>
      {consequence && (
        <p ref={consequenceRef} className="text-xs mt-2 m-0 font-medium" style={{ color: "var(--orchestr-danger)" }}>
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
    </>
  );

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
        className={`rounded-2xl p-6 w-full mx-4 outline-none flex flex-col ${wide ? "max-w-[560px] max-h-[85vh]" : "max-w-[400px] max-h-[calc(100dvh-2rem)]"}`}
        style={{
          background: "var(--orchestr-surface-raised)",
          border: "1px solid var(--orchestr-line-strong)",
          boxShadow: "0 16px 48px rgba(0,0,0,0.6)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {lead && (
          <span className="grid place-items-center w-9 h-9 shrink-0 rounded-lg mb-3" style={LEAD_TONE[lead.tone]} aria-hidden>
            {lead.icon}
          </span>
        )}
        <h2 className="text-[15px] font-semibold m-0 mb-2 break-words" style={{ color: "var(--orchestr-ink)" }}>
          {title}
        </h2>
        {wide ? (
          <>
            {says}
            <div
              role="region"
              aria-label={wide}
              tabIndex={0}
              className="mt-3 -mx-6 px-6 flex-1 min-h-0 overflow-y-auto"
              style={{ outlineOffset: -2 }}
            >
              {children}
            </div>
            {asks}
          </>
        ) : (
          <div
            ref={bodyRef}
            {...(scrolls && { role: "region", "aria-label": title, tabIndex: 0 })}
            className="-mx-6 px-6 -mb-1 pb-1 min-h-0 overflow-y-auto"
            style={{ outlineOffset: -2 }}
          >
            {says}
            {children}
            {asks}
          </div>
        )}
        {refusal}
        <DialogActions
          className={wide ? "mt-4 -mx-6 px-6 pt-4 border-t border-[var(--orchestr-line)]" : "mt-5"}
          confirmRef={confirmRef}
          cancelRef={cancelRef}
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
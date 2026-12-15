"use client";

import { History } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

interface ResumeDraftModalProps {
  /** Short heading, e.g. "Resume your draft?". */
  title: string;
  /** Recognition line, e.g. "You have an unsaved workflow from 5m ago." */
  message: string;
  /** Primary path — load the saved draft into the editor. */
  onContinue: () => void;
  /** Secondary path — discard the draft and start from the clean canvas. */
  onStartFresh: () => void;
  continueLabel?: string;
  startFreshLabel?: string;
}

/** Blocking resume decision over a frozen editor — Escape and backdrop clicks do nothing; the two buttons are the only exits. */
export function ResumeDraftModal({
  title,
  message,
  onContinue,
  onStartFresh,
  continueLabel = "Continue draft",
  startFreshLabel = "Start fresh",
}: ResumeDraftModalProps) {
  return (
    <ConfirmDialog
      open
      dismissible={false}
      lead={{ icon: <History size={17} />, tone: "accent" }}
      title={title}
      message={message}
      confirmLabel={continueLabel}
      onConfirm={() => onContinue()}
      cancelLabel={startFreshLabel}
      onCancel={onStartFresh}
    />
  );
}

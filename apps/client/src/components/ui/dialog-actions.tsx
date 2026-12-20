"use client";

import type { ReactNode, Ref } from "react";
import { Button } from "./button";

/** A third way out of a dialog, left of its cancel and primary. */
export interface DialogAlt {
  label: ReactNode;
  onClick: () => void;
  /** Drawn in the danger colour, e.g. "Discard my changes". */
  destructive?: boolean;
  /** It is what `busy` waits on, so it reads as busy instead of the primary. */
  running?: boolean;
}

/** THE dialog button row: an optional third way out on the left, cancel, then the one primary — brand blue, or solid danger when `destructive`; too narrow for all three, the third way out takes its own line; `busy` holds every button, keeping focus where it is, and marks only the one running busy. */
export function DialogActions({
  confirmRef,
  cancelRef,
  confirmLabel,
  confirmIcon,
  confirmTitle,
  confirmDisabled = false,
  destructive = false,
  onConfirm,
  cancelLabel = "Cancel",
  onCancel,
  alt,
  busy = false,
  className,
}: {
  confirmRef?: Ref<HTMLButtonElement>;
  cancelRef?: Ref<HTMLButtonElement>;
  confirmLabel: ReactNode;
  /** A mark shown before the confirm label. */
  confirmIcon?: ReactNode;
  /** Why the confirm is held off, as its tooltip. */
  confirmTitle?: string;
  confirmDisabled?: boolean;
  destructive?: boolean;
  onConfirm: () => void;
  /** Null for no cancel button, where Escape and the backdrop are the way out. */
  cancelLabel?: string | null;
  onCancel: () => void;
  alt?: DialogAlt;
  busy?: boolean;
  className?: string;
}) {
  const altRuns = busy && Boolean(alt?.running);
  return (
    <div className={`flex flex-wrap items-center justify-end gap-2 ${className ?? ""}`}>
      {alt && (
        <Button
          type="button"
          variant={alt.destructive ? "destructive" : "secondary"}
          size="sm"
          className="mr-auto"
          disabled={busy}
          focusableWhenDisabled
          pending={altRuns}
          onClick={alt.onClick}
        >
          {alt.label}
        </Button>
      )}
      <div className="flex flex-wrap justify-end gap-2 ml-auto">
        {cancelLabel !== null && (
          <Button ref={cancelRef} type="button" variant="secondary" size="sm" disabled={busy} focusableWhenDisabled onClick={onCancel}>
            {cancelLabel}
          </Button>
        )}
        <Button
          ref={confirmRef}
          type="button"
          variant={destructive ? "destructiveSolid" : "ai"}
          size="sm"
          disabled={confirmDisabled || altRuns}
          focusableWhenDisabled={!confirmDisabled}
          pending={busy && !altRuns}
          title={confirmTitle}
          onClick={onConfirm}
        >
          {confirmIcon}
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

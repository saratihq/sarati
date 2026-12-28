"use client";

import { useEffect, type RefObject } from "react";

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

// A modal opened over this one keeps its own keys.
function isUnderAnother(dialog: HTMLElement | null): boolean {
  const active = document.activeElement;
  return Boolean(active && !dialog?.contains(active) && active.closest('[aria-modal="true"]'));
}

function wrapTarget(dialog: HTMLElement, back: boolean): HTMLElement | null {
  const active = document.activeElement;
  if (isUnderAnother(dialog)) return null;
  const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.matches(":disabled") && !el.closest("[inert]"));
  if (focusables.length === 0) return null;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const at = focusables.indexOf(active as HTMLElement);
  if (at === -1) return back ? last : first;
  if (back) return at === 0 ? last : null;
  return at === focusables.length - 1 ? first : null;
}

/** A modal dialog's keys: Escape calls `onEscape` of the topmost, and Tab and Shift+Tab cycle through its enabled controls, taking focus back in from wherever it fell, so it never reaches what's behind it. */
export function useDialogKeys(dialog: RefObject<HTMLElement | null>, onEscape: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Marked as taken: the one above may be gone, and the focus back here, before this one is asked.
        if (e.defaultPrevented || isUnderAnother(dialog.current)) return;
        e.preventDefault();
        onEscape();
        return;
      }
      if (e.key !== "Tab" || !dialog.current) return;
      const target = wrapTarget(dialog.current, e.shiftKey);
      if (!target) return;
      e.preventDefault();
      target.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog, onEscape]);
}

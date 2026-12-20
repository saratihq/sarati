"use client";

import { useEffect, type RefObject } from "react";

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

function wrapTarget(dialog: HTMLElement, back: boolean): HTMLElement | null {
  const active = document.activeElement;
  // A modal opened over this one keeps its own Tab.
  if (active && !dialog.contains(active) && active.closest('[aria-modal="true"]')) return null;
  const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.matches(":disabled") && !el.closest("[inert]"));
  if (focusables.length === 0) return null;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const at = focusables.indexOf(active as HTMLElement);
  if (at === -1) return back ? last : first;
  if (back) return at === 0 ? last : null;
  return at === focusables.length - 1 ? first : null;
}

/** A modal dialog's keys: Escape calls `onEscape`, and Tab and Shift+Tab cycle through its enabled controls, taking focus back in from wherever it fell, so it never reaches what's behind it. */
export function useDialogKeys(dialog: RefObject<HTMLElement | null>, onEscape: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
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

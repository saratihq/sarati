"use client";

import { create } from "zustand";

// App-wide feedback store, rendered by <Toaster />. Success/info auto-dismiss; errors stick until closed.

const AUTO_DISMISS_MS = 5000;

export type ToastKind = "success" | "error" | "info" | "warning";

export interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  description?: string;
  /** All it is about, which `description` cuts short; shown in its place on a click. */
  all?: readonly string[];
  /** Inline action button (e.g. Undo) rendered beside the text. */
  action?: { label: string; onClick: () => void };
  /** Fires exactly once, when the toast leaves the stack (timeout, ✕, or the page leaving under an Undo window). */
  onDismiss?: () => void;
}

interface ToastState {
  toasts: ToastItem[];
  /** Returns the toast's id, so whatever made it obsolete can dismiss it. */
  push: (kind: ToastKind, title: string, description?: string, all?: readonly string[]) => number;
  dismiss: (id: number) => void;
}

let nextId = 1;

const CARRIED_KEY = "sarati:carried-error";

/** Says the error the page before this one left for it, once. */
export function sayCarriedError(): void {
  try {
    const raw = window.sessionStorage.getItem(CARRIED_KEY);
    window.sessionStorage.removeItem(CARRIED_KEY);
    const { title, description } = JSON.parse(raw ?? "{}") as { title?: string; description?: string };
    if (title) toast.error(title, description);
  } catch {
    // Storage blocked or tampered with: there is nothing to say.
  }
}

const leaveHandlers = new Map<number, () => void>();
let watchingPageHide = false;

function leaveAll(): void {
  for (const leave of [...leaveHandlers.values()]) leave();
}

export const useToasts = create<ToastState>((set, get) => ({
  toasts: [],
  push: (kind, title, description, all) => {
    const id = nextId++;
    set((s) => ({ toasts: [...s.toasts, { id, kind, title, description, all }] }));
    if (kind !== "error" && kind !== "warning") {
      setTimeout(() => get().dismiss(id), AUTO_DISMISS_MS);
    }
    return id;
  },
  dismiss: (id) => {
    const item = get().toasts.find((t) => t.id === id);
    if (!item) return;
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    item.onDismiss?.();
  },
}));

const noticeOf = new Map<string, number>();

export const toast = {
  success: (title: string, description?: string) => useToasts.getState().push("success", title, description),
  error: (title: string, description?: string) => useToasts.getState().push("error", title, description),
  /** An error said here and again on the page this tab is on its way to, such as sign-in after the session ended. */
  errorAcrossPages: (title: string, description?: string) => {
    try {
      window.sessionStorage.setItem(CARRIED_KEY, JSON.stringify({ title, description }));
    } catch {
      // Storage blocked: it is still said here.
    }
    return toast.error(title, description);
  },
  info: (title: string, description?: string) => useToasts.getState().push("info", title, description),
  warning: (title: string, description?: string, all?: readonly string[]) =>
    useToasts.getState().push("warning", title, description, all),
  dismiss: (id: number) => useToasts.getState().dismiss(id),
  /** A notice about `subject`, in place of the one before it; it goes once `settled` is called for that subject. */
  about: (subject: string, kind: ToastKind, title: string, description?: string) => {
    toast.settled(subject);
    noticeOf.set(subject, useToasts.getState().push(kind, title, description));
  },
  settled: (subject: string) => {
    const id = noticeOf.get(subject);
    if (id !== undefined) toast.dismiss(id);
    noticeOf.delete(subject);
  },
  /** Undo window: commits only when the toast leaves un-undone, or the page goes away first. Exactly one of onCommit/onUndo runs. */
  undoable: (title: string, description: string | undefined, handlers: { onCommit: () => void; onUndo: () => void }) => {
    const id = nextId++;
    let undone = false;
    const timer = setTimeout(() => useToasts.getState().dismiss(id), AUTO_DISMISS_MS);
    const item: ToastItem = {
      id,
      kind: "info",
      title,
      description,
      action: {
        label: "Undo",
        onClick: () => {
          undone = true; // before dismiss, so onDismiss skips the commit
          useToasts.getState().dismiss(id);
          handlers.onUndo();
        },
      },
      onDismiss: () => {
        clearTimeout(timer);
        leaveHandlers.delete(id);
        if (!undone) handlers.onCommit();
      },
    };
    useToasts.setState((s) => ({ toasts: [...s.toasts, item] }));
    // Leaving is not an undo: the timer dies with the page, so the window closes and commits now.
    leaveHandlers.set(id, () => useToasts.getState().dismiss(id));
    if (!watchingPageHide) {
      window.addEventListener("pagehide", leaveAll);
      watchingPageHide = true;
    }
  },
};
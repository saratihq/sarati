import { useEffect } from "react";

const SESSIONS_CHANGED = "sarati:sessions-changed";
const SIGNING_OUT = "sarati:signing-out";

/** Tell every list of this account's sessions on the page that some of them ended. */
export function announceSessionsChanged(): void {
  window.dispatchEvent(new Event(SESSIONS_CHANGED));
}

/** Tell this browser's other tabs that this one took up a new session, whose token and cookie they share. */
export function tellOtherTabs(): void {
  store(SESSIONS_CHANGED);
}

/** Tell every tab of this browser, this one too, that it is about to sign out. */
export function announceSigningOut(): void {
  window.dispatchEvent(new Event(SIGNING_OUT));
  store(SIGNING_OUT);
}

function store(change: string): void {
  try {
    window.localStorage.setItem(change, String(Date.now()));
  } catch {
    // Storage off or full: the change is made all the same.
  }
}

/** Call `listener` whenever {@link announceSessionsChanged} is called in this tab or {@link tellOtherTabs} in another; answers how to stop. */
export function onSessionsChanged(listener: () => void): () => void {
  return onChange(SESSIONS_CHANGED, listener);
}

/** Call `listener` whenever any tab of this browser is about to sign out ({@link announceSigningOut}); answers how to stop. */
export function onSigningOut(listener: () => void): () => void {
  return onChange(SIGNING_OUT, listener);
}

/** Call `listener` whenever `change` is announced in this tab or stored by another; answers how to stop. */
export function onChange(change: string, listener: () => void): () => void {
  // A tab never hears what it stored itself.
  const stored = (e: StorageEvent) => {
    if (e.key === change) listener();
  };
  window.addEventListener(change, listener);
  window.addEventListener("storage", stored);
  return () => {
    window.removeEventListener(change, listener);
    window.removeEventListener("storage", stored);
  };
}

/** Run `reload` whenever {@link onSessionsChanged} hears of a change. */
export function useSessionsChanged(reload: () => unknown): void {
  useEffect(() => onSessionsChanged(() => void reload()), [reload]);
}

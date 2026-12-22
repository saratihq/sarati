import { useEffect } from "react";

const SESSIONS_CHANGED = "sarati:sessions-changed";

/** Tell every list of this account's sessions on the page that some of them ended. */
export function announceSessionsChanged(): void {
  window.dispatchEvent(new Event(SESSIONS_CHANGED));
}

/** Tell this browser's other tabs that this one took up a new session, whose token and cookie they share. */
export function tellOtherTabs(): void {
  try {
    window.localStorage.setItem(SESSIONS_CHANGED, String(Date.now()));
  } catch {
    // Storage off or full: the session is taken up all the same.
  }
}

/** Call `listener` whenever {@link announceSessionsChanged} is called in this tab or {@link tellOtherTabs} in another; answers how to stop. */
export function onSessionsChanged(listener: () => void): () => void {
  // A tab never hears what it stored itself.
  const stored = (e: StorageEvent) => {
    if (e.key === SESSIONS_CHANGED) listener();
  };
  window.addEventListener(SESSIONS_CHANGED, listener);
  window.addEventListener("storage", stored);
  return () => {
    window.removeEventListener(SESSIONS_CHANGED, listener);
    window.removeEventListener("storage", stored);
  };
}

/** Run `reload` whenever {@link onSessionsChanged} hears of a change. */
export function useSessionsChanged(reload: () => unknown): void {
  useEffect(() => onSessionsChanged(() => void reload()), [reload]);
}

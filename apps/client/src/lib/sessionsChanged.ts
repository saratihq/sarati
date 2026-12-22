import { useEffect } from "react";

const SESSIONS_CHANGED = "sarati:sessions-changed";

/** Tell every tab of this browser that some of this account's sessions ended, and that its own may hold a new token. */
export function announceSessionsChanged(): void {
  window.dispatchEvent(new Event(SESSIONS_CHANGED));
  // The other tabs hear a stored value change; this one does not.
  window.localStorage.setItem(SESSIONS_CHANGED, String(Date.now()));
}

/** Call `listener` whenever {@link announceSessionsChanged} is called, in this tab or another; answers how to stop. */
export function onSessionsChanged(listener: () => void): () => void {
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

/** Run `reload` whenever {@link announceSessionsChanged} says this account's sessions changed. */
export function useSessionsChanged(reload: () => unknown): void {
  useEffect(() => onSessionsChanged(() => void reload()), [reload]);
}

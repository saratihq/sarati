import { useEffect } from "react";

const SESSIONS_CHANGED = "sarati:sessions-changed";

/** Tell every list of this account's sessions on the page that some of them ended. */
export function announceSessionsChanged(): void {
  window.dispatchEvent(new Event(SESSIONS_CHANGED));
}

/** Run `reload` whenever {@link announceSessionsChanged} says this account's sessions changed. */
export function useSessionsChanged(reload: () => unknown): void {
  useEffect(() => {
    const listener = () => void reload();
    window.addEventListener(SESSIONS_CHANGED, listener);
    return () => window.removeEventListener(SESSIONS_CHANGED, listener);
  }, [reload]);
}

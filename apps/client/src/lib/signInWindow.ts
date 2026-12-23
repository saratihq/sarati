/** The one window every sign-in shares. Once a later sign-in has it, `taken` fires, and the earlier one can't steer or close it. */
export interface SignInWindow {
  taken: AbortSignal;
  readonly closed: boolean;
  go: (url: string) => void;
  close: () => void;
}

let current: AbortController | undefined;

/** Takes the window over, or answers null where the browser blocks it. Must be called inside a click gesture. */
export function openSignInWindow(): SignInWindow | null {
  const popup = window.open("about:blank", "orchestr-connect", "popup,width=500,height=700");
  if (!popup) return null;
  current?.abort();
  current = new AbortController();
  const taken = current.signal;
  return {
    taken,
    get closed() {
      return popup.closed;
    },
    go: (url) => {
      if (taken.aborted) return;
      popup.location.href = url;
      popup.focus();
    },
    close: () => {
      if (!taken.aborted) popup.close();
    },
  };
}

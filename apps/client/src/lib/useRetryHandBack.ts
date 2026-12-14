"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";

/** A load a control runs, like an inline Retry: `retrying` while it runs; then, if focus fell to the page or is still on the control it ran from (`from`, by default the one focused as `run` is called), it goes to `place` once the page is `ready` — a container, never a control, so another Enter does nothing and Tab goes on into it. */
export function useRetryHandBack(ready: boolean, place: () => HTMLElement | null | undefined) {
  const [retrying, setRetrying] = useState(false);
  const [settled, setSettled] = useState(0);
  const ranFrom = useRef<Element | null>(null);
  const handBack = useEffectEvent(() => {
    const focused = document.activeElement;
    if (!ready || (focused !== document.body && focused !== ranFrom.current)) return;
    const at = place();
    // Refused when it's in the tab order already: a control would take the next Enter.
    if (!at || at.tabIndex >= 0) return;
    // Focusable only until it loses focus, so a click in it never focuses it.
    at.tabIndex = -1;
    at.addEventListener("blur", () => at.removeAttribute("tabindex"), { once: true });
    at.focus();
  });

  useEffect(() => {
    if (settled > 0) handBack();
  }, [settled]);

  const run = async (load: () => Promise<unknown>, from: Element | null = document.activeElement) => {
    ranFrom.current = from;
    setRetrying(true);
    try {
      await load();
    } finally {
      setRetrying(false);
      setSettled((n) => n + 1);
    }
  };

  return { retrying, run };
}

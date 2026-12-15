"use client";

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { focusContainer, handsFocusBack } from "@/lib/focusReturn";

/** A load a control runs, like an inline Retry: `retrying` while it runs; then, if focus fell to the page or is still on the control it ran from (`from`, by default the one focused as `run` is called), it goes to `place` once the page is `ready`, else to the section it ran in — a container, never a control, so another Enter does nothing and Tab goes on into it. `lost` does the same for a control taken away while it held focus with no load of its own, as when what it would load came some other way. */
export function useRetryHandBack(ready: boolean, place: () => HTMLElement | null | undefined) {
  const [retrying, setRetrying] = useState(false);
  const [settled, setSettled] = useState(0);
  const ranFrom = useRef<Element | null>(null);
  const ranIn = useRef<HTMLElement | null>(null);
  const claim = useRef<(() => void) | null>(null);
  const release = useCallback(() => {
    claim.current?.();
    claim.current = null;
  }, []);
  const handBack = useEffectEvent(() => {
    release();
    const focused = document.activeElement;
    if (!ready || (focused !== document.body && focused !== ranFrom.current)) return;
    const at = place() ?? ranIn.current;
    // Refused when it's in the tab order already: a control would take the next Enter.
    if (!at || at.tabIndex >= 0) return;
    focusContainer(at);
  });

  useEffect(() => {
    if (settled > 0) handBack();
  }, [settled]);

  // Gone, it hands nothing back: a layout cleanup, so the page's own keeper sees that before the control leaves.
  useLayoutEffect(() => release, [release]);

  const ranAt = useCallback((from: Element | null) => {
    ranFrom.current = from;
    ranIn.current = from?.closest("section") ?? null;
  }, []);

  const run = async (load: () => Promise<unknown>, from: Element | null = document.activeElement) => {
    ranAt(from);
    release();
    if (from) claim.current = handsFocusBack(from);
    setRetrying(true);
    try {
      await load();
    } finally {
      setRetrying(false);
      setSettled((n) => n + 1);
    }
  };

  const lost = useCallback(
    (from: Element) => {
      ranAt(from);
      setSettled((n) => n + 1);
    },
    [ranAt],
  );

  return { retrying, run, lost };
}

/** What {@link useRetryHandBack} gives: whether its load runs, the way to run one, and `lost`, the hand-back for a control taken away while it held focus. */
export type RetryHandBack = ReturnType<typeof useRetryHandBack>;

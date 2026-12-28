import { useLayoutEffect, type RefObject } from "react";

const HELD_MS = 300;

/** Once the window closes, its place takes no press for a moment, or the second of two quick taps lands on what lay under it. */
export function usePlaceHeld(window: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const closing = window.current;
    return () => {
      if (closing) hold(closing.getBoundingClientRect());
    };
  }, [window]);
}

function hold({ left, top, width, height }: DOMRect): void {
  const cover = document.createElement("div");
  cover.dataset.placeHeld = "";
  cover.setAttribute("aria-hidden", "true");
  // Right below the dialogs, so one that opens at once is not held.
  Object.assign(cover.style, { position: "fixed", zIndex: "299", touchAction: "none", left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
  document.body.append(cover);
  setTimeout(() => cover.remove(), HELD_MS);
}

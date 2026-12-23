import { useSyncExternalStore } from "react";

// The panel's 452px and the canvas's toolbar both fit from here up.
const QUERY = "(width < 800px)";

const query = () => (typeof window === "undefined" ? undefined : window.matchMedia?.(QUERY));

/** Whether the open composer takes the canvas's whole room, for want of width to stand beside it. */
export const composerCovers = () => query()?.matches ?? false;

function subscribe(changed: () => void) {
  const media = query();
  media?.addEventListener("change", changed);
  return () => media?.removeEventListener("change", changed);
}

/** `composerCovers`, followed as the window changes its width. */
export const useComposerCovers = () => useSyncExternalStore(subscribe, composerCovers, () => false);

"use client";

import { useEffect } from "react";

/** Scrolls to `#id` once, when the address asks for it and what it names has loaded: the browser looks for it before it is there. */
export function useLandOn(id: string, loaded: boolean): void {
  useEffect(() => {
    if (loaded && window.location.hash === `#${id}`) document.getElementById(id)?.scrollIntoView();
  }, [id, loaded]);
}

"use client";

import { useEffect, useRef, type RefObject } from "react";

/** Whether the component that calls it is still on the page, for an answer that can come after it was closed. */
export function useShown(): RefObject<boolean> {
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  return shown;
}

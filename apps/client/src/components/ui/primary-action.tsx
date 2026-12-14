"use client";

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from "react";

interface Blue {
  holder: string | null;
  claim: (id: string) => void;
  release: (id: string) => void;
}

const BlueContext = createContext<Blue | null>(null);

/** Keeps one blue button on a Settings screen: the inline form last opened or focused holds it, else the page's own primary. */
export function PrimaryActionScope({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<string[]>([]);
  const claim = useCallback((id: string) => setOpen((ids) => (ids.at(-1) === id ? ids : [...ids.filter((x) => x !== id), id])), []);
  const release = useCallback((id: string) => setOpen((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : ids)), []);
  const value = useMemo(() => ({ holder: open.at(-1) ?? null, claim, release }), [open, claim, release]);
  return <BlueContext.Provider value={value}>{children}</BlueContext.Provider>;
}

/** The variant of a page's own primary action: blue unless an inline form holds the blue. */
export function usePagePrimary(): "ai" | "secondary" {
  return useContext(BlueContext)?.holder ? "secondary" : "ai";
}

/** An inline form's hold on the blue while `open`: its commit's variant, and the focus handler that takes the blue back. */
export function useFormPrimary(open: boolean): { variant: "ai" | "secondary"; onFocus: () => void } {
  const blue = useContext(BlueContext);
  const id = useId();
  const claim = blue?.claim;
  const release = blue?.release;
  useEffect(() => {
    if (!open || !claim || !release) return;
    claim(id);
    return () => release(id);
  }, [open, id, claim, release]);
  const holds = !blue || blue.holder === id || (open && blue.holder === null);
  return { variant: holds ? "ai" : "secondary", onFocus: () => claim?.(id) };
}

"use client";

import { useEffect, useState, type RefObject } from "react";
import { focusContainer, handsFocusBackItself } from "@/lib/focusReturn";

/** The attribute that marks a list whose rows {@link useKeepFocus} keeps focus among. */
export const FOCUS_ROWS = "data-focus-rows";

const CONTROL = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

interface Spot {
  control: Element;
  list: Element | null;
  row: Element | null;
  rowAt: number;
  controlAt: number;
}

const RING: FocusOptions & { focusVisible: boolean } = { focusVisible: true };

const controlsOf = (row: Element) => [...row.querySelectorAll<HTMLElement>(CONTROL)].filter((c) => !c.matches(":disabled"));

function spotOf(control: Element, region: HTMLElement): Spot {
  const list = control.closest(`[${FOCUS_ROWS}]`);
  const rows = list && region.contains(list) ? [...list.children] : [];
  const row = rows.find((r) => r.contains(control)) ?? null;
  if (!row) return { control, list: null, row: null, rowAt: -1, controlAt: 0 };
  return { control, list, row, rowAt: rows.indexOf(row), controlAt: Math.max(0, controlsOf(row).indexOf(control as HTMLElement)) };
}

function landing({ list, row, rowAt, controlAt }: Spot): HTMLElement | null {
  if (!list?.isConnected || !row) return null;
  if (row.parentElement === list) return controlsOf(row)[0] ?? null;
  const rows = [...list.children];
  for (const next of [...rows.slice(rowAt), ...rows.slice(0, rowAt).reverse()]) {
    const controls = controlsOf(next);
    if (controls.length > 0) return controls[Math.min(controlAt, controls.length - 1)];
  }
  return null;
}

/** When the control focus is on in `region` goes and focus falls to the page, unless a pointer last pressed it or put focus on it: in a row of a {@link FOCUS_ROWS} list, to the same control, ringed, in the row now in its row's place, else in the row before, or to the row's first control when the row stayed; otherwise to `region`. A dialog's controls, one whose load hands focus back itself, and focus an effect of the commit that took the control moved, are left to them. */
export function useKeepFocus(region: RefObject<HTMLElement | null>) {
  const [gone, setGone] = useState<Spot | null>(null);

  useEffect(() => {
    const root = region.current;
    if (!gone || !root || document.activeElement !== document.body) return;
    const at = landing(gone);
    if (at) at.focus(RING);
    else focusContainer(root);
  }, [gone, region]);

  useEffect(() => {
    const root = region.current;
    if (!root) return;
    let spot: Spot | null = null;
    let byKeys = true;
    let spotByKeys = false;
    const onPointerDown = () => {
      byKeys = false;
    };
    // Chromium rings no control focused after a shortcut.
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey && !e.ctrlKey && !e.altKey) byKeys = true;
    };
    // The press decides, not a later key: a click with no count came from a key or assistive tech; a held control takes none.
    const onClick = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('[aria-disabled="true"]')) return;
      byKeys = e.detail === 0;
      spotByKeys = byKeys;
    };
    // Focus coming back to the same control, as with the window, keeps a pointer's press.
    const onFocusIn = (e: FocusEvent) => {
      const control = e.target as Element;
      spotByKeys = byKeys && (control !== spot?.control || spotByKeys);
      spot = control === root || control.closest('[aria-modal="true"]') ? null : spotOf(control, root);
    };
    // Read once the blur settles: taking the control away or disabling it also blurs it, and those keep the spot.
    const onFocusOut = (e: FocusEvent) => {
      const control = e.target as Element;
      queueMicrotask(() => {
        const left = control.isConnected && !control.matches(":disabled") && document.activeElement !== control;
        if (left && spot?.control === control) spot = null;
      });
    };
    // Lands in a render of its own: React runs the effects of the commit that took the control first.
    const watch = new MutationObserver(() => {
      if (!spot || spot.control.isConnected) return;
      if (spotByKeys && document.activeElement === document.body && !handsFocusBackItself(spot.control)) setGone(spot);
      spot = null;
    });
    // On the document, in capture: the input may be outside `region`, and is known before any handler of it acts.
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("click", onClick, true);
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    watch.observe(root, { childList: true, subtree: true });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("click", onClick, true);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      watch.disconnect();
    };
  }, [region]);
}

"use client";

const handingBack = new WeakSet<Element>();

/** Focus options that ring what they focus, as a key's focus is, even right after a pointer press. */
export const RING: FocusOptions & { focusVisible: boolean } = { focusVisible: true };

/** Marks `control` as one whose load hands focus back itself once it is gone, so nothing else moves it first; returns what unmarks it, for once that load has handed focus back or never will. */
export function handsFocusBack(control: Element): () => void {
  handingBack.add(control);
  return () => handingBack.delete(control);
}

/** Whether `control` is one whose load hands focus back itself. */
export function handsFocusBackItself(control: Element): boolean {
  return handingBack.has(control);
}

/** Focuses `at`, a container: focusable only until it loses focus, so a click in it never focuses it, unless it has a tabindex of its own. */
export function focusContainer(at: HTMLElement): void {
  if (!at.hasAttribute("tabindex")) {
    at.tabIndex = -1;
    at.addEventListener("blur", () => at.removeAttribute("tabindex"), { once: true });
  }
  at.focus();
}

const OPENED_IN = 'section, header, main, [role="dialog"], [role="alertdialog"]';

/** Remembers what has the focus as a dialog opens. What it returns hands the focus to `to`, else back there, else, once that is gone, to the part of the page it was in. */
export function rememberOpener(): (to?: HTMLElement | null) => void {
  const opener = document.activeElement as HTMLElement | null;
  const openedIn = opener?.closest<HTMLElement>(OPENED_IN) ?? null;
  return (to) => {
    const back = to ?? opener;
    back?.focus?.();
    if (back && document.activeElement !== back && openedIn?.isConnected) focusContainer(openedIn);
  };
}

let leaving = false;

/** For a press whose page gives way to another: {@link takeFocusOver} there puts the focus on what stands in its place. */
export function leaveFocusTo(): void {
  leaving = document.activeElement !== document.body;
}

/** Focuses `at` once, on the page a press called {@link leaveFocusTo} for, unless something there has the focus. */
export function takeFocusOver(at: HTMLElement | null): void {
  if (leaving && document.activeElement === document.body) at?.focus();
  leaving = false;
}

/** As a `ref`: focus inside `at` goes to what is around it as `at` is taken off the page, which would have it otherwise. */
export function leaveFocusAround(at: HTMLElement | null): () => void {
  const around = at?.parentElement;
  return () => {
    if (around && at.contains(document.activeElement)) focusContainer(around);
  };
}

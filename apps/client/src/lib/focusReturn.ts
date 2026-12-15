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

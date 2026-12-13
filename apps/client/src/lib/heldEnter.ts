/** Page-wide: a held Enter repeats only on what it went down on, so its auto-repeats never press what focus moves to, like a confirm it opened or the opener a confirm closed back to; returns the uninstall. */
export function guardHeldEnter(): () => void {
  let downOn: EventTarget | null = null;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter") return;
    if (!e.repeat) downOn = e.target;
    else if (e.target !== downOn) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}

const PERSON_ACTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/** Scrolls the element with `id` to the top of the view and keeps it there while the page around it loads, until the person scrolls, types or clicks; returns the stop. */
export function keepInView(id: string): () => void {
  const align = () => document.getElementById(id)?.scrollIntoView({ block: "start" });
  const resized = new ResizeObserver(align);
  const stop = () => {
    resized.disconnect();
    for (const act of PERSON_ACTS) window.removeEventListener(act, stop, true);
  };
  for (const act of PERSON_ACTS) window.addEventListener(act, stop, { capture: true, passive: true });
  resized.observe(document.body);
  align();
  return stop;
}

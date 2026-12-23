import { act } from "@testing-library/react";
import { vi } from "vitest";

/** Makes the window `px` wide for `(width < Npx)` queries, which jsdom doesn't answer; what it returns resizes it. */
export function windowOf(px: number): (px: number) => void {
  let width = px;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (media: string) => ({
    get matches() {
      return width < Number(/^\(width < (\d+)px\)$/.exec(media)![1]);
    },
    addEventListener: (_: "change", changed: () => void) => listeners.add(changed),
    removeEventListener: (_: "change", changed: () => void) => listeners.delete(changed),
  }));
  return (next) =>
    act(() => {
      width = next;
      listeners.forEach((changed) => changed());
    });
}

import { vi } from "vitest";

/** One widget Turnstile rendered: what it was asked for, and its callbacks to drive. */
export interface RenderedCheck {
  options: Record<string, unknown> & { sitekey: string; action: string };
  pass: (token: string) => void;
  fail: () => void;
  /** Turnstile decides it needs the person to answer. */
  ask: () => void;
}

/** A stand-in for Cloudflare's `window.turnstile`, recording every widget rendered and removed. */
export function fakeTurnstile() {
  const rendered: RenderedCheck[] = [];
  const remove = vi.fn();
  window.turnstile = {
    render: (_container, options) => {
      rendered.push({
        options: options as unknown as RenderedCheck["options"],
        pass: (token) => options.callback(token),
        fail: () => options["error-callback"](),
        ask: () => options["before-interactive-callback"]?.(),
      });
      return `w-${rendered.length}`;
    },
    remove,
  };
  return { rendered, remove, latest: () => rendered.at(-1)! };
}

/** Lays every element out `width` pixels wide, as a column the check measures; returns the undo. */
export function columnWidth(width: number): () => void {
  const spy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  return () => spy.mockRestore();
}

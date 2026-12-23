import { vi } from "vitest";

/** The browser's own locks, shared by every tab: one holder of a name at a time, each waiter leaving once its signal says so. */
export function webLocks(): void {
  const last = new Map<string, Promise<unknown>>();
  const request = (name: string, ...rest: unknown[]) => {
    const work = rest.at(-1) as () => Promise<unknown>;
    const signal = rest.length > 1 ? (rest[0] as { signal: AbortSignal }).signal : undefined;
    const before = last.get(name) ?? Promise.resolve();
    const turn = new Promise<void>((resolve, reject) => {
      void before.finally(() => resolve());
      signal?.addEventListener("abort", () => reject(signal.reason as Error));
    });
    const done = turn.then(work);
    last.set(name, Promise.allSettled([before, done]));
    return done;
  };
  vi.stubGlobal("navigator", { locks: { request } });
}

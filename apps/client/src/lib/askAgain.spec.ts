import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { ASK_AGAIN_MS, askAgain } from "@/lib/askAgain";

const { first, most } = ASK_AGAIN_MS;
const load = vi.fn();
/** How long it is until the load is asked for again. */
const until = () => {
  const from = Date.now();
  load.mockClear();
  vi.advanceTimersToNextTimer();
  expect(load).toHaveBeenCalledTimes(1);
  return Date.now() - from;
};

beforeEach(() => {
  load.mockReset();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("askAgain", () => {
  it("waits longer each time, up to the most", () => {
    const again = askAgain(load);
    const waits = Array.from({ length: 6 }, () => (again.later(new Error("away")), until()));
    expect(waits).toEqual([first, 2 * first, 4 * first, 8 * first, most, most]);
  });

  it("never asks sooner than the service says", () => {
    const busy = (s: number) => new ApiError("Too many requests", 429, undefined, undefined, s);
    const again = askAgain(load);
    const waits = [40, 1].map((s) => (again.later(busy(s)), until()));
    expect(waits).toEqual([40_000, 2 * first]);
  });

  it("asks once for two failures, and not at all after a session that has ended or once stopped", () => {
    const again = askAgain(load);
    again.later(new Error("away"));
    again.later(new Error("away"));
    expect(vi.getTimerCount()).toBe(1);
    again.stop();
    expect(vi.getTimerCount()).toBe(0);
    again.later(new ApiError("Your session has ended", 401));
    expect(vi.getTimerCount()).toBe(0);
  });
});

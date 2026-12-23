import { ApiError } from "@/api/client";

/** The wait before a failed load is asked again; it doubles up to the most. */
export const ASK_AGAIN_MS = { first: 2_000, most: 30_000 };

/** Asks `load` again by itself after a failure: each time later, never sooner than the service says, and not after a 401, which only a sign-in settles. */
export function askAgain(load: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const stop = () => clearTimeout(timer);
  const later = (e: unknown) => {
    stop();
    const refusal = e instanceof ApiError ? e : null;
    if (refusal?.status === 401) return;
    const wait = Math.min(ASK_AGAIN_MS.most, ASK_AGAIN_MS.first * 2 ** failures++);
    timer = setTimeout(load, Math.max(wait, (refusal?.retryAfterS ?? 0) * 1000));
  };
  return { later, stop };
}

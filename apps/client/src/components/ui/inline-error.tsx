"use client";

import { useLayoutEffect, useRef } from "react";
import { RetryLink } from "@/components/ui/retry-link";
import type { RetryHandBack } from "@/lib/useRetryHandBack";

/** THE inline "this list failed to load" row — keeps a failure from reading as an empty collection; its Retry stays in place while `retry.load` runs, and its message quiet, so each new failure is announced again; taken away while its Retry holds focus, it hands focus on as a Retry that loaded would. */
export function InlineError({
  message,
  retry,
}: {
  message: string;
  /** The load Retry awaits, run through the hand-back that keeps focus while it runs and places it after. */
  retry?: { handBack: RetryHandBack; load: () => Promise<unknown> };
}) {
  const retrying = retry?.handBack.retrying ?? false;
  const lost = retry?.handBack.lost;
  const row = useRef<HTMLDivElement>(null);
  // A layout cleanup runs before the row leaves the page, so focus is still where it was.
  useLayoutEffect(() => {
    const at = row.current;
    return () => {
      const held = document.activeElement;
      if (lost && held && at?.contains(held)) lost(held);
    };
  }, [lost]);
  return (
    <div
      ref={row}
      className="flex items-center justify-between gap-3 py-2 px-3 rounded-lg"
      style={{ background: "var(--orchestr-danger-tint)" }}
    >
      <span
        key={retrying ? "retrying" : "failed"}
        role={retrying ? undefined : "alert"}
        className="text-xs"
        style={{ color: "var(--orchestr-danger)" }}
      >
        {message}
      </span>
      {retry && (
        <RetryLink retrying={retrying} onRetry={() => void retry.handBack.run(retry.load)} className="text-xs shrink-0" />
      )}
    </div>
  );
}

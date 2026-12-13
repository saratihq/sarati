"use client";

import { RetryLink } from "@/components/ui/retry-link";

/** THE inline "this list failed to load" row — keeps a failure from reading as an empty collection; `retrying` keeps its Retry in place while it runs. */
export function InlineError({ message, onRetry, retrying = false }: { message: string; onRetry?: () => void; retrying?: boolean }) {
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-3 py-2 px-3 rounded-lg"
      style={{ background: "var(--orchestr-danger-tint)" }}
    >
      <span className="text-xs" style={{ color: "var(--orchestr-danger)" }}>
        {message}
      </span>
      {onRetry && <RetryLink retrying={retrying} onRetry={onRetry} className="text-xs shrink-0" />}
    </div>
  );
}

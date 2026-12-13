"use client";

import { useRef, type ReactNode } from "react";
import { InlineError } from "@/components/ui/inline-error";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

/** Where a section's content loads: `error` with a Retry that stays in place while `onRetry` runs, then hands focus to what replaced it, or to its section when nothing did; `children` otherwise. */
export function RetryRegion({
  error,
  onRetry,
  className,
  children,
}: {
  error: string | null;
  onRetry: () => Promise<unknown>;
  className?: string;
  children: ReactNode;
}) {
  const region = useRef<HTMLDivElement>(null);
  const { retrying, run } = useRetryHandBack(error === null, () =>
    region.current?.hasChildNodes() ? region.current : region.current?.closest("section"),
  );
  return (
    <div ref={region} className={`rounded-lg ${className ?? ""}`}>
      {error === null ? children : <InlineError message={error} retrying={retrying} onRetry={() => void run(onRetry)} />}
    </div>
  );
}

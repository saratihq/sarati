"use client";

/** An inline Retry that stays in place, reading "Retrying…", while its load runs, so focus on it never drops to the page. */
export function RetryLink({ retrying, onRetry, className }: { retrying: boolean; onRetry: () => void; className: string }) {
  return (
    <button
      type="button"
      aria-disabled={retrying || undefined}
      onClick={() => !retrying && onRetry()}
      className={`bg-transparent border-none p-0 cursor-pointer underline aria-disabled:no-underline aria-disabled:cursor-wait rounded outline-none focus-visible:ring-2 focus-visible:ring-[var(--orchestr-ai)] ${className}`}
      style={{ color: "var(--orchestr-ink)" }}
    >
      {retrying ? "Retrying…" : "Retry"}
    </button>
  );
}

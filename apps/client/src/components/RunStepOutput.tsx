"use client";

import { useCallback, useEffect, useState } from "react";
import * as api from "@/api/client";
import { RetryRegion } from "@/components/ui/retry-region";

// A text reads as it is; anything else as JSON, an empty text too, so there is always something to see.
function shownAs(returned: api.StepOutput): string {
  if (returned.output_truncated) return returned.output_preview ?? "";
  const value = returned.output;
  return typeof value === "string" && value !== "" ? value : JSON.stringify(value, null, 2);
}

// An output too large to store is kept as its head — say so, in the unit the cap is counted in.
function truncationNote(cut: NonNullable<api.StepOutput["output_truncated"]>): string {
  const n = (chars: number) => chars.toLocaleString("en-US");
  return `Output too large to store — ${n(cut.size_chars)} characters, cap ${n(cut.max_chars)}. Showing the start of it.`;
}

/** What one step of a run returned, read from the service once this is shown. */
export default function RunStepOutput({ runId, stepKey, label }: { runId: string; stepKey: string; label: string }) {
  const [returned, setReturned] = useState<api.StepOutput | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      api.getStepOutput(runId, stepKey).then(
        (output) => {
          setReturned(output);
          setError(null);
        },
        (e: unknown) => setError(e instanceof Error ? e.message : "Couldn't load what this step returned."),
      ),
    [runId, stepKey],
  );
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <RetryRegion error={error} onRetry={load} className="mt-1.5">
      {returned === null ? (
        <p role="status" className="text-[12px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Loading…
        </p>
      ) : (
        <>
          {returned.output_truncated && (
            <p
              className="text-[11px] m-0 mb-1.5 break-words"
              style={{ color: "var(--orchestr-warning)" }}
              data-testid="run-step-output-truncated"
            >
              {truncationNote(returned.output_truncated)}
            </p>
          )}
          <pre
            role="region"
            aria-label={label}
            tabIndex={0}
            className="m-0 p-2.5 rounded-lg text-[11px] font-mono leading-relaxed max-h-80 overflow-auto whitespace-pre-wrap break-words"
            style={{ background: "var(--orchestr-field-strong)", color: "var(--orchestr-ink-muted)" }}
          >
            {shownAs(returned)}
          </pre>
        </>
      )}
    </RetryRegion>
  );
}

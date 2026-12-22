"use client";

import { AuthHeading, AuthShell } from "@/components/AuthShell";
import { Button } from "@/components/ui/button";

export const UNREACHABLE_TITLE = "Can't reach your instance";

/** The screen for a service that didn't answer: its heading takes focus and `error` is read out each time it shows, so a retry that fails too is heard. */
export function ServiceUnreachable({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <AuthShell title={UNREACHABLE_TITLE}>
      <AuthHeading title={UNREACHABLE_TITLE} subtitle="The Sarati server didn't answer" focus />
      <p role="alert" className="text-[13px] text-center leading-relaxed m-0 mb-6" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {error}
      </p>
      <Button variant="secondary" className="w-full" onClick={onRetry}>
        Try again
      </Button>
    </AuthShell>
  );
}

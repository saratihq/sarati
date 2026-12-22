"use client";

import { ApiError } from "@/api/client";
import { AuthHeading, AuthShell } from "@/components/AuthShell";
import { Button } from "@/components/ui/button";
import { authErrorOf } from "@/lib/authErrors";

function subtitleOf(error: Error): string {
  if (!(error instanceof ApiError)) return "The Sarati server didn't answer";
  return error.status === 429 ? "The Sarati server is limiting requests" : "The Sarati server ran into a problem";
}

/** The screen for a service that didn't answer, failed or is limiting requests: its heading takes focus and what to do is read out each time it shows, so a retry that fails too is heard. */
export function ServiceUnreachable({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { title, body } = authErrorOf(error);
  return (
    <AuthShell title={title}>
      <AuthHeading title={title} subtitle={subtitleOf(error)} focus />
      <p role="alert" className="text-[13px] text-center leading-relaxed m-0 mb-6" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {body}
      </p>
      <Button variant="secondary" className="w-full" onClick={onRetry}>
        Try again
      </Button>
    </AuthShell>
  );
}

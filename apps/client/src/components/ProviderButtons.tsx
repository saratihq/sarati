"use client";

import { useState } from "react";
import type { SignInProvider } from "@/api/client";
import { ProviderMark } from "@/components/ProviderMarks";
import { Button } from "@/components/ui/button";
import { useLeavingState } from "@/lib/providerFlow";
import { continueWith, PROVIDER_PLACE } from "@/lib/signInProviders";

// Google's branding keeps its G on a light or dark fill, never the brand blue.
const takesPrimary = (provider: SignInProvider) => provider !== "google";

/** One full-width "Continue with …" button per provider, stacked; the lone door on a screen is its primary action. */
export function ProviderButtons({
  providers,
  primary = false,
  onStart,
}: {
  providers: readonly SignInProvider[];
  primary?: boolean;
  /** Sends this tab to the provider; rejects, with the reason to show, when it can't. */
  onStart: (provider: SignInProvider) => Promise<void>;
}) {
  const [busy, setBusy] = useLeavingState();
  const [leaving, setLeaving] = useState<SignInProvider | null>(null);
  const [error, setError] = useState<string | null>(null);

  const start = async (provider: SignInProvider) => {
    setError(null);
    setLeaving(provider);
    setBusy(true);
    try {
      await onStart(provider);
    } catch (err) {
      setError(err instanceof Error ? err.message : `${continueWith(provider)} couldn't start. Try again.`);
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      {providers.map((provider) => (
        <Button
          key={provider}
          type="button"
          variant={primary && providers.length === 1 && takesPrimary(provider) ? "ai" : "secondary"}
          size="lg"
          className="w-full gap-3"
          disabled={busy}
          onClick={() => void start(provider)}
        >
          <ProviderMark provider={provider} />
          {busy && leaving === provider ? `Redirecting to ${PROVIDER_PLACE[provider]}...` : continueWith(provider)}
        </Button>
      ))}
      {error && (
        <p className="text-xs mt-1 m-0" role="alert" style={{ color: "var(--orchestr-danger)" }}>
          {error}
        </p>
      )}
    </div>
  );
}

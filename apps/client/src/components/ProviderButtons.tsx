"use client";

import { useState } from "react";
import type { SignInProvider } from "@/api/client";
import { ClickCheckSlot, type ClickCheck } from "@/components/BotCheck";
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
  botCheck,
  onStart,
}: {
  providers: readonly SignInProvider[];
  primary?: boolean;
  /** The check a sign-in that could make an account runs as its button is pressed; never single sign-on's, which the service doesn't check. */
  botCheck?: ClickCheck;
  /** Sends this tab to the provider, carrying the check's token if one came; rejects, with the reason to show, when it can't. */
  onStart: (provider: SignInProvider, botToken: string | null) => Promise<void>;
}) {
  const [busy, setBusy] = useLeavingState();
  const [leaving, setLeaving] = useState<SignInProvider | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (provider: SignInProvider) => {
    if (busy) return;
    setError(null);
    setLeaving(provider);
    setBusy(true);
    const check = provider === "oidc" ? undefined : botCheck;
    try {
      setChecking(Boolean(check));
      const botToken = check ? await check.run() : null;
      setChecking(false);
      await onStart(provider, botToken);
    } catch (err) {
      setChecking(false);
      setError(err instanceof Error ? err.message : `${continueWith(provider)} couldn't start. Try again.`);
      setBusy(false);
    }
  };

  const label = (provider: SignInProvider) => {
    if (!busy || leaving !== provider) return continueWith(provider);
    return checking ? "Checking you're a person..." : `Redirecting to ${PROVIDER_PLACE[provider]}...`;
  };

  return (
    <div>
      <div className="flex flex-col gap-2.5">
        {providers.map((provider) => (
          <Button
            key={provider}
            type="button"
            variant={primary && providers.length === 1 && takesPrimary(provider) ? "ai" : "secondary"}
            size="lg"
            className="w-full gap-3 aria-disabled:cursor-default aria-disabled:opacity-50"
            aria-disabled={busy || undefined}
            onClick={() => void start(provider)}
          >
            <ProviderMark provider={provider} />
            {label(provider)}
          </Button>
        ))}
      </div>
      {botCheck && <ClickCheckSlot check={botCheck} />}
      {error && (
        <p className="text-xs m-0 mt-3.5" role="alert" style={{ color: "var(--orchestr-danger)" }}>
          {error}
        </p>
      )}
    </div>
  );
}

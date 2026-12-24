"use client";

import { useEffect, useState } from "react";
import { composerStatus, type ComposerAvailability } from "@/api/agent";
import type { Workspace } from "@/store/useOrgs";

/**
 * Whether the composer is available to you in the active workspace (whose Anthropic key it uses),
 * probed ONCE per page load and shared by every entry point; switching workspace reloads the page.
 *
 * `null` means "still probing": callers render the composer as neither present
 * nor refused, so a slow probe never flashes a disabled state at an install
 * that has the composer.
 */
let cached: Promise<ComposerAvailability> | null = null;

/**
 * Drop the cached probe. The Anthropic key is set in Settings at runtime, so this
 * DOES change while the tab is open — without this, saving a key looks like it did
 * nothing until a full reload.
 */
export function refreshComposerAvailability(): void {
  cached = null;
}

function composerAvailability(): Promise<ComposerAvailability> {
  cached ??= composerStatus();
  return cached;
}

export function useComposerAvailable(): ComposerAvailability | null {
  const [state, setState] = useState<ComposerAvailability | null>(null);

  useEffect(() => {
    let live = true;
    void composerAvailability().then((a) => {
      if (live) setState(a);
    });
    return () => {
      live = false;
    };
  }, []);

  return state;
}

/** The one-line explanation beside a disabled entry point. In an organization the composer uses its key, never the person's own. */
export function composerDisabledHint(a: ComposerAvailability, workspace: Workspace): string {
  return a.reason === "anthropic_api_key_missing"
    ? workspace.kind === "team"
      ? `AI composer needs an Anthropic API key for ${workspace.name ?? "this organization"} — an owner or admin adds it in Settings`
      : "AI composer needs an Anthropic API key — add one under Settings"
    : a.reason === "caller_auth_unconfigured"
      ? "AI composer isn't configured on this instance — see docs"
      : a.reason === "rate_limited"
        ? "AI composer: too many requests — try again in a minute"
        : "AI composer isn't available on this instance";
}

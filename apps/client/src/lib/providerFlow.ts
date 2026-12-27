import { useEffect, useState } from "react";
import * as api from "@/api/client";
import { isSignInProvider } from "@/lib/signInProviders";

const PENDING_KEY = "sarati:oidc-pending";

/** Why a flow went to the provider: to sign in, to connect it to this account, or to confirm it's you. */
export type FlowPurpose = "sign_in" | "link" | "reverify";

const PURPOSES: readonly string[] = ["sign_in", "link", "reverify"] satisfies FlowPurpose[];

export const isFlowPurpose = (value: unknown): value is FlowPurpose => typeof value === "string" && PURPOSES.includes(value);

/** What the tab that started a provider flow remembers until the provider sends the person back. */
export interface PendingFlow {
  provider: api.SignInProvider;
  /** The per-tab secret: only its sha256 ever reaches the service before the callback. */
  binding: string;
  purpose: FlowPurpose;
  return_to: string;
  invite_token?: string;
  state?: string;
  /** Where a confirm-it's-you that fails goes back to, when it began somewhere other than Settings. */
  back_to?: string;
  /** What the way back reads, e.g. "Back to Connect your AI assistant". */
  back_label?: string;
}

/** Thrown when this browser cannot run the flow at all, before anything is sent. */
export class FlowBrowserError extends Error {}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function createBinding(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function bindingHash(binding: string): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new FlowBrowserError("Signing in this way needs a secure page — open Sarati over https, or at localhost on this machine.");
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(binding));
  return base64url(new Uint8Array(digest));
}

export function writePending(pending: PendingFlow): void {
  try {
    window.sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  } catch {
    throw new FlowBrowserError(
      "This browser is blocking site storage, which signing in this way needs to finish in this tab. Allow it for this site and try again.",
    );
  }
}

function isPending(value: unknown): value is PendingFlow {
  const p = value as Partial<PendingFlow> | null;
  return (
    isSignInProvider(p?.provider) &&
    typeof p?.binding === "string" &&
    isFlowPurpose(p.purpose) &&
    typeof p.return_to === "string" &&
    (p.state === undefined || typeof p.state === "string") &&
    (p.invite_token === undefined || typeof p.invite_token === "string") &&
    (p.back_to === undefined || typeof p.back_to === "string") &&
    (p.back_label === undefined || typeof p.back_label === "string")
  );
}

/** Read the pending flow and forget it, so a reload or a second tab can never replay it. */
export function takePending(): PendingFlow | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_KEY);
    window.sessionStorage.removeItem(PENDING_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    // A tab the previous release sent to single sign-on stored no provider.
    const read = parsed && typeof parsed === "object" && !("provider" in parsed) ? { ...parsed, provider: "oidc" } : parsed;
    return isPending(read) ? read : null;
  } catch {
    return null;
  }
}

/** What a flow is for, and what it carries there. */
export type Flow =
  | { purpose: "sign_in"; returnTo: string; inviteToken?: string; chooseAccount?: boolean; botToken?: string }
  | { purpose: "link"; returnTo: string }
  | { purpose: "reverify"; returnTo: string; back?: FlowBack };

/** The way back from a flow that fails, to where it began. */
export interface FlowBack {
  to: string;
  label: string;
}

/** Start a flow in this tab and send the person to the provider. */
export async function beginProviderFlow(provider: api.SignInProvider, flow: Flow): Promise<void> {
  const binding = createBinding();
  const hash = await bindingHash(binding);
  const pending: PendingFlow = {
    provider,
    binding,
    purpose: flow.purpose,
    return_to: flow.returnTo,
    ...(flow.purpose === "sign_in" && flow.inviteToken ? { invite_token: flow.inviteToken } : {}),
    ...(flow.purpose === "reverify" && flow.back ? { back_to: flow.back.to, back_label: flow.back.label } : {}),
  };
  writePending(pending);
  let started: api.ProviderFlowStart;
  try {
    started = await startFlow(provider, flow, hash);
  } catch (err) {
    takePending();
    throw err;
  }
  writePending({ ...pending, state: started.state });
  window.location.assign(started.authorize_url);
}

function startFlow(provider: api.SignInProvider, flow: Flow, hash: string): Promise<api.ProviderFlowStart> {
  switch (flow.purpose) {
    case "sign_in":
      return api.startProviderSignIn(provider, hash, {
        inviteToken: flow.inviteToken,
        chooseAccount: flow.chooseAccount,
        botToken: flow.botToken,
      });
    case "link":
      return api.startProviderLink(provider, hash);
    case "reverify":
      return api.startProviderReverify(provider, hash);
  }
}

/** Busy state for a control that leaves for the provider: Back restores the page from the back-forward cache, so it clears then. */
export function useLeavingState(): [boolean, (busy: boolean) => void] {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => e.persisted && setBusy(false);
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  return [busy, setBusy];
}

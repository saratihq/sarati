"use client";

import * as api from "@/api/client";
import type { AuthScheme, NodeTypeEntry } from "@/api/client";
import { appDisplayName } from "@/lib/connections";
import { openSignInWindow, type SignInWindow } from "@/lib/signInWindow";

// Bring-your-own-auth: the user's OWN credential for an SDK app — a pasted key/basic creds,
// or their own OAuth app. Only rows carrying an `authScheme` are BYO-able; Composio apps are managed-only.

/** A BYO-connectable app: its slug, a display name, and the auth shape to render. */
export interface ByoApp {
  slug: string;
  name: string;
  scheme: AuthScheme;
}

/** An app with no form of its own here takes its key as it stands. */
export const unlistedApp = (slug: string): ByoApp => ({ slug, name: appDisplayName(slug), scheme: { type: "custom" } });

/** A token people make for their own account: what the app calls it, and where it is made. */
export interface PersonalToken {
  label: string;
  where: string;
}

const PERSONAL_TOKENS: Record<string, PersonalToken> = {
  asana: {
    label: "Personal access token",
    where: "In Asana: your photo → Settings → Apps → View developer console → Create new token.",
  },
  todoist: {
    label: "API token",
    where: "In Todoist: your photo → Settings → Integrations → Developer → Copy API token.",
  },
};

/** Where the key of an app is made, for one that asks what the key may do or is paid for apart from the app itself. */
const KEY_HINTS: Record<string, string> = {
  buffer:
    "In Buffer: Settings → API → create a key. Tick account:read, posts:write, assets:read and assets:write; the last two are for pictures. Pick the longest time; after it the key stops working.",
  claude:
    "Make a key at https://platform.claude.com/keys/api-keys. You need credit there first: buy some, or claim what comes with Claude Max, Ultra or Team.",
  gemini:
    "Make a key at https://aistudio.google.com/apikey. Some models are free up to a limit; for the others, set up billing there.",
  mistral: "Make a key at https://console.mistral.ai/api-keys. It answers only with a paid Mistral plan, or with credit and pay-as-you-go switched on there.",
  openai:
    "Make a key at https://platform.openai.com/api-keys. You need credit there first: buy some, or claim what comes with ChatGPT Pro or Business.",
};

export function keyHintOf({ slug }: ByoApp): string | undefined {
  return KEY_HINTS[slug];
}

/** What people look for when an app reaches it for them. */
const FOUND_BY: Record<string, string> = {
  buffer: "linkedin company page facebook page instagram threads bluesky mastodon twitter social media",
};

/** Whether an app is what `search` looks for: every word is in its name, or starts a word of what it reaches. */
export function appMatches({ slug, name }: { slug: string; name: string }, search: string): boolean {
  const named = `${slug} ${name}`.toLowerCase();
  const reaches = ` ${FOUND_BY[slug] ?? ""}`;
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) => named.includes(word) || (word !== "" && reaches.includes(` ${word}`)));
}

/** The token an OAuth app takes in place of a sign-in, if it has one. */
export function personalTokenOf({ slug, scheme }: ByoApp): PersonalToken | null {
  return scheme.type === "oauth2" ? (PERSONAL_TOKENS[slug] ?? null) : null;
}

/** The apps somebody can connect with a credential of their own. */
export async function loadByoApps(): Promise<ByoApp[]> {
  return byoAppsIn((await api.listNodeTypes("orchestr")).node_types);
}

/** The app in `catalog` that connects with a key here: it takes one, and there is no one-click sign-in for it. Null for any other. */
export async function keyAppIn(catalog: NodeTypeEntry[], slug: string): Promise<ByoApp | null> {
  const app = byoAppsIn(catalog).find((one) => one.slug === slug);
  if (!app || (app.scheme.type === "oauth2" && !personalTokenOf(app))) return null;
  const { managed_available: managed } = await api.getConnectionCapabilities();
  if (managed && (await api.listManagedApps()).apps.some((one) => one.slug === slug)) return null;
  return app;
}

/** Every SDK app with a non-`none` auth scheme; rows are per-action, so the first scheme per slug wins. */
function byoAppsIn(node_types: NodeTypeEntry[]): ByoApp[] {
  const bySlug = new Map<string, AuthScheme>();
  for (const nt of node_types) {
    const scheme = nt.authScheme;
    if (!scheme || scheme.type === "none") continue;
    if (!bySlug.has(nt.category)) bySlug.set(nt.category, scheme);
  }
  return [...bySlug.entries()]
    .map(([slug, scheme]) => ({ slug, name: appDisplayName(slug), scheme }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Shape a BYO credential per the app's scheme — must match the service's `toDirectCredential`
 * (`value` for a key/token, `{ username, password }` for basic). Null when required fields are missing.
 */
export function shapeDirectCredential(
  scheme: AuthScheme,
  fields: { token?: string; username?: string; password?: string },
): Record<string, unknown> | null {
  if (scheme.type === "apiKey" || scheme.type === "custom" || scheme.type === "oauth2") {
    const value = fields.token?.trim();
    return value ? { value } : null;
  }
  if (scheme.type === "basic") {
    const username = fields.username?.trim();
    const password = fields.password ?? "";
    return username && password ? { username, password } : null;
  }
  return null;
}

// Kept in step with managedConnect's popup timeout.
const OAUTH_TIMEOUT_MS = 3 * 60 * 1_000;

export type ByoOAuthOutcome =
  | { ok: true; connection: api.Connection }
  | {
      ok: false;
      reason: "blocked" | "start-failed" | "cancelled" | "superseded" | "timeout";
      message?: string;
    };

/**
 * Run the OAuth code flow in a popup; `ownClient` runs it against the user's OWN app, new or kept. The callback page
 * posts back to `window.opener`, so the editor underneath stays put. Must be called inside a click gesture. A later
 * sign-in ends it as superseded, whatever it is waiting for.
 */
export async function connectByoOAuth(
  provider: string,
  ownClient?: api.ByoOAuthClient | api.SameOAuthApp,
): Promise<ByoOAuthOutcome> {
  const popup = openSignInWindow();
  if (!popup) return { ok: false, reason: "blocked" };
  const superseded = new Promise<ByoOAuthOutcome>((resolve) => {
    popup.taken.addEventListener("abort", () => resolve({ ok: false, reason: "superseded" }), { once: true });
  });
  return await Promise.race([signIn(popup, provider, ownClient), superseded]);
}

async function signIn(
  popup: SignInWindow,
  provider: string,
  ownClient?: api.ByoOAuthClient | api.SameOAuthApp,
): Promise<ByoOAuthOutcome> {
  let start: { authorize_url: string; state: string };
  try {
    start = await api.startIntegrationOAuth(provider, ownClient);
  } catch (e) {
    popup.close();
    return {
      ok: false,
      reason: "start-failed",
      message: e instanceof Error ? e.message : undefined,
    };
  }
  popup.go(start.authorize_url);

  return await new Promise<ByoOAuthOutcome>((resolve) => {
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      clearInterval(timer);
    };
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const data = ev.data as {
        type?: string;
        ok?: boolean;
        error?: string;
        connection?: api.Connection;
        state?: string | null;
      } | null;
      if (!data || data.type !== "orchestr-oauth") return;
      // An app may refuse without the state; a connection counts only for the sign-in it was made by.
      if (data.state !== start.state && (data.ok || data.state)) return;
      cleanup();
      popup.close();
      resolve(
        data.ok && data.connection
          ? { ok: true, connection: data.connection }
          : { ok: false, reason: "cancelled", message: data.error },
      );
    };
    window.addEventListener("message", onMessage);
    const deadline = Date.now() + OAUTH_TIMEOUT_MS;
    const timer = setInterval(() => {
      if (popup.taken.aborted) {
        cleanup();
      } else if (popup.closed) {
        cleanup();
        resolve({ ok: false, reason: "cancelled" });
      } else if (Date.now() > deadline) {
        cleanup();
        popup.close();
        resolve({ ok: false, reason: "timeout" });
      }
    }, 1_000);
  });
}

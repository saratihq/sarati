import type { AccountIdentity, Connection } from "@/api/client";

/**
 * Only rows a step can actually run as. A pending/expired/failed row hard-errors at run time, so every
 * run-bound surface MUST filter through this before offering or auto-attaching. No status = active.
 */
export function activeConnections(connections: Connection[]): Connection[] {
  return connections.filter((c) => (c.status ?? "active") === "active");
}

/** Connections serving an app slug: exact provider match, or a family match (`google` → `google-sheets.*`). */
export function matchingConnections(connections: Connection[], appSlug: string | undefined): Connection[] {
  if (!appSlug) return [];
  return connections.filter((c) => c.provider === appSlug || appSlug.startsWith(`${c.provider}-`));
}

/** What a person recognises an account by: its email, else its handle, name or id. */
export function accountLabel(account: AccountIdentity): string {
  return account.email ?? account.handle ?? account.name ?? account.id ?? "an unnamed account";
}

/** `orchestr (T0BFMNPDEQ2)` — the label plus the id someone can compare with what the provider shows. */
export function describeAccount(account: AccountIdentity): string {
  const label = accountLabel(account);
  return account.id !== null && account.id !== label ? `${label} (${account.id})` : label;
}

/** Human label for a connection option/row: its name, else the account it signs in as, else just the app. */
export function connectionLabel(c: Connection): string {
  const named = c.display_name || (c.account ? accountLabel(c.account) : "");
  return named ? `${c.provider} · ${named}` : c.provider;
}

/** Apps that spell their name otherwise than capitals at the front of each word. */
const SPELLED_OTHERWISE = new Map([
  ["ai", "AI"],
  ["clickup", "ClickUp"],
  ["csv", "CSV"],
  ["github", "GitHub"],
  ["graphql", "GraphQL"],
  ["hackernews", "Hacker News"],
  ["http", "HTTP"],
  ["hubspot", "HubSpot"],
  ["json", "JSON"],
  ["openai", "OpenAI"],
  ["pdf", "PDF"],
  ["qrcode", "QR Code"],
  ["rss", "RSS"],
  ["xml", "XML"],
]);

/** Human name for an app slug when the catalog name isn't at hand: "google-sheets" → "Google Sheets". */
export function appDisplayName(slug: string): string {
  const spelled = SPELLED_OTHERWISE.get(slug);
  if (spelled) return spelled;
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

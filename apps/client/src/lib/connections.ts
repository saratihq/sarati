import type { AccountIdentity, Connection } from "@/api/client";
import type { EnvironmentSlot } from "@/api/environments";
import { formatDate, formatExactTime, formatShortMoment } from "@/lib/format";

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

/** Two accounts named beside each other: by their labels, with their ids only where those are the same. */
export function namedApart(one: AccountIdentity, other: AccountIdentity): [string, string] {
  const named = accountLabel(one) === accountLabel(other) ? describeAccount : accountLabel;
  return [named(one), named(other)];
}

/** What a connection is called: the name it was given, else the account the app told us; null with neither. */
export function connectionName(c: Connection): string | null {
  return c.display_name || (c.account ? accountLabel(c.account) : null);
}

const accountBesideName = (c: Connection): string | null => (c.display_name && c.account ? accountLabel(c.account) : null);

const readsAs = (c: Connection) => JSON.stringify([appDisplayName(c.provider), connectionName(c), accountBesideName(c)]);

/** The day `c` was connected, to the second where one of `among` would read the same. */
function connectedOn(c: Connection, among: Connection[]): string | null {
  if (!c.created_at) return null;
  const day = formatDate(c.created_at);
  const alike = among.some((o) => o.id !== c.id && readsAs(o) === readsAs(c) && formatDate(o.created_at) === day);
  return `connected ${alike ? formatExactTime(c.created_at) : day}`;
}

/** What tells `c` apart beside its name: its account and the day it was connected. */
export function connectionDetails(c: Connection, among: Connection[] = []): string[] {
  return [accountBesideName(c), connectedOn(c, among)].filter((part) => part !== null);
}

/** The day `c` was connected, only where one of `among` has the same app, name and account. */
export function connectedWhereAlike(c: Connection, among: Connection[]): string | null {
  return among.some((o) => o.id !== c.id && readsAs(o) === readsAs(c)) ? connectedOn(c, among) : null;
}

/** `c` where only words can tell it apart: its name or else `app`, its account, and the day where one of `among` reads the same. */
export function connectionCalled(c: Connection, app: string, among: Connection[]): string {
  const parts = [c.display_name || app, c.account && accountLabel(c.account), connectedWhereAlike(c, among)];
  return [...new Set(parts.filter(Boolean))].join(", ");
}

/** `c` in one line for a list: its app and its name, with its details where one of `among` is called the same. */
export function connectionLabel(c: Connection, among: Connection[] = []): string {
  const short = (o: Connection) => [appDisplayName(o.provider), connectionName(o)].filter(Boolean).join(" · ");
  const alike = among.some((o) => o.id !== c.id && short(o) === short(c));
  return alike ? [short(c), ...connectionDetails(c, among)].join(" · ") : short(c);
}

/** When `c` was connected, for one that has no name or that another of `among` is `called` the same as; null where that is enough. */
function toldByMoment(c: Connection, among: Connection[], called: (o: Connection) => string | null): string | null {
  const alike = among.filter((o) => o.id !== c.id && called(o) === called(c));
  if (!c.created_at || (connectionName(c) && alike.length === 0)) return null;
  const moment = formatShortMoment(c.created_at);
  return alike.some((o) => formatShortMoment(o.created_at) === moment) ? formatShortMoment(c.created_at, true) : moment;
}

/** `c` where its app is said beside it: its name and account, or when it was connected where that doesn't tell it apart from `among`, the list it is in; without one it stands alone. */
export function accountChoice(c: Connection, among?: Connection[]): string {
  const called = (o: Connection) => [connectionName(o), accountBesideName(o)].join("\n");
  const moment = toldByMoment(c, among ?? [], called);
  const parts = [c.display_name, c.account && accountLabel(c.account), moment && !among ? `connected ${moment}` : moment];
  return [...new Set(parts.filter(Boolean))].join(", ") || "An unnamed account";
}

/** `c` as a sentence about its app calls it: "Head office", or "the account from Dec 28, 12:04". */
export function accountCalled(c: Connection, among: Connection[] = []): string {
  const name = connectionName(c);
  const moment = toldByMoment(c, among, connectionName);
  if (name) return moment ? `${name} from ${moment}` : name;
  return moment ? `the account from ${moment}` : "the account set there";
}

/** `c` in a sentence that names its app itself. */
export function accountInWords(c: Connection, among: Connection[] = []): string {
  const name = c.display_name ? `“${c.display_name}”` : connectionName(c);
  const details = connectionDetails(c, among).join(", ");
  if (name) return details ? `${name} (${details})` : name;
  return details ? `the account ${details}` : "this account";
}

/** The connection a slot holds: as the pool has it, else what the slot tells of another member's. */
export function connectionInSlot(slot: EnvironmentSlot, pool: Connection[] = []): Connection {
  const own = pool.find((c) => c.id === slot.connection_id);
  if (own) return own;
  // The service labels a connection with neither name nor account by its app's slug.
  const unnamed = slot.account_label === slot.app || slot.app.startsWith(`${slot.account_label}-`);
  return {
    id: slot.connection_id,
    provider: slot.app,
    display_name: unnamed ? null : slot.account_label,
    auth_type: "",
    status: slot.status,
    status_reason: slot.status_reason,
    checkable: slot.checkable,
    never_checked: slot.never_checked,
    created_at: slot.connected_at,
  };
}

type Trouble = Exclude<NonNullable<Connection["status"]>, "active">;

// `hint` is fallback copy: the connection's own `status_reason` wins.
const TROUBLE: Record<Trouble, { label: string; color: string; tint: string; hint: string }> = {
  pending: {
    label: "Pending",
    color: "var(--orchestr-warning)",
    tint: "var(--orchestr-warning-tint)",
    hint: "Sign-in wasn't finished — reconnect to complete it",
  },
  expired: {
    label: "Expired",
    color: "var(--orchestr-danger)",
    tint: "var(--orchestr-danger-tint)",
    hint: "Access has expired — reconnect to fix it",
  },
  failed: {
    label: "Failed",
    color: "var(--orchestr-danger)",
    tint: "var(--orchestr-danger-tint)",
    hint: "This connection stopped working",
  },
};

/** What an active connection says of itself: that it works only where its app was asked or a person signed in. */
function standing({ checkable, never_checked }: Pick<Connection, "checkable" | "never_checked">): string {
  if (checkable === false) return "Saved — its key can't be checked";
  return never_checked ? "Saved — not checked yet" : "Connected and active";
}

/** How a connection's health reads everywhere: its dot's colour and what that says, its status word unless it is active, and why. */
export function connectionHealth(connection: Pick<Connection, "status" | "status_reason" | "checkable" | "never_checked">) {
  const { status, status_reason } = connection;
  const trouble = !status || status === "active" ? null : TROUBLE[status];
  const reason = status_reason || trouble?.hint;
  return {
    trouble,
    dot: trouble?.color ?? (status_reason ? "var(--orchestr-warning)" : "var(--orchestr-success)"),
    reason,
    says: reason ?? standing(connection),
  };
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

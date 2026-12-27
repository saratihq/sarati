// The one place display formats live. All helpers take ISO strings and degrade to an em dash on bad input.

const DASH = "—";

function parse(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "Jan 5, 2026" — lists and metadata where the day matters. */
export function formatDate(iso: string | null | undefined): string {
  const d = parse(iso);
  if (!d) return DASH;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** "Jan 5, 2026, 3:05:09 PM" — tells two moments of one day apart. */
export function formatExactTime(iso: string | null | undefined): string {
  const d = parse(iso);
  if (!d) return DASH;
  return d.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "medium" });
}

/** "December 1" on the UTC calendar — a day the server counts in UTC, never shifted into the viewer's zone. */
export function formatUtcDay(iso: string | null | undefined): string {
  const d = parse(iso);
  if (!d) return DASH;
  return d.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
}

/** "Oct 9, 3:05 PM" — a moment that is minutes or days away, by the viewer's clock or that of `timeZone`. */
export function formatDateTime(iso: string | null | undefined, timeZone?: string): string {
  const d = parse(iso);
  if (!d) return DASH;
  return d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone });
}

/** "9:00 AM" — a time of day kept as "09:00", in the format every moment here is told in. */
export function formatTimeOfDay(time: string): string {
  return new Date(`2000-01-01T${time}Z`).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
}

/** "Dec 28, 12:04" — the day and the time on a 24-hour clock, for a narrow place; `exact` with the seconds. */
export function formatShortMoment(iso: string | null | undefined, exact = false): string {
  const d = parse(iso);
  if (!d) return DASH;
  const second = exact ? "2-digit" : undefined;
  return d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second, hourCycle: "h23" });
}

const NAMED = 3;

/** "a, b and c", and "a, b, c and 2 more" for five. */
export function listed(names: string[]): string {
  const more = names.length - NAMED;
  if (more > 0) return `${names.slice(0, NAMED).join(", ")} and ${more} more`;
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** "25,000" */
export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

/** "420ms" / "3.2s" / "2m 14s" / "1h 4m" — run durations from milliseconds. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return DASH;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

// Casing fixes for schema keys that would otherwise title-case awkwardly.
const KEY_ACRONYMS: Record<string, string> = {
  id: "ID",
  ids: "IDs",
  url: "URL",
  urls: "URLs",
  uri: "URI",
  api: "API",
  json: "JSON",
  html: "HTML",
  csv: "CSV",
  sql: "SQL",
  ip: "IP",
  ms: "ms",
  rss: "RSS",
};

/** "channel_id" / "channelId" → "Channel ID" — config-form labels from schema keys. */
export function humanizeKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[_\-\s.]+/)
    .filter(Boolean);
  if (words.length === 0) return key;
  return words
    .map((w) => {
      const lower = w.toLowerCase();
      return KEY_ACRONYMS[lower] ?? lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

/** A field's name on every screen: its own from the catalog, or one made from its key. */
export function fieldName(key: string, spec: { label?: string } | undefined): string {
  return spec?.label ?? humanizeKey(key);
}

/** `words`, which somebody else wrote, as a sentence others can follow. */
export function sentenced(words: string): string {
  return /[.!?]$/.test(words) ? words : `${words}.`;
}

/** "just now" / "5m ago" / "3h ago" / "2d ago", falling back to formatDate past a week. */
export function timeAgo(iso: string | null | undefined): string {
  const d = parse(iso);
  if (!d) return DASH;
  const seconds = Math.floor((Date.now() - d.getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return formatDate(iso);
}

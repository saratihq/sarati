import { apiBaseUrl } from "@/lib/config";
import { clearLocalSession, localSessionExpiresAt, readLocalSession, writeLocalSession } from "@/lib/localSession";

const REFRESH_URL = `${apiBaseUrl}/api/auth/session/refresh`;

/** How long before its access token lapses this browser renews it, so a request never carries one about to. */
export const REFRESH_AHEAD_MS = 2 * 60_000;

/** One renewal at a time across this browser's tabs: each renewal rotates the refresh cookie they share. */
const REFRESH_LOCK = "sarati-session-refresh";

/** A renewal's outcome: a fresh token, the session ended (and forgotten here), or no answer for now — `status` null when the service was unreachable. */
export type Renewal =
  | { kind: "renewed"; token: string }
  | { kind: "ended" }
  | { kind: "unavailable"; status: number | null; body: unknown };

let inFlight: Promise<Renewal> | null = null;

/** Whether the stored access token lapses within {@link REFRESH_AHEAD_MS}. */
export function dueForRefresh(): boolean {
  const lapses = localSessionExpiresAt();
  return lapses !== null && lapses - Date.now() < REFRESH_AHEAD_MS;
}

/** Renew the access token `stale` was, once for every caller at the same moment. */
export function refreshSession(stale: string): Promise<Renewal> {
  inFlight ??= exclusively(() => renew(stale)).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Whether this browser's refresh cookie named a live session, now taken up here — `unknown` when no answer said either way. */
export type Resumed = "held" | "none" | "unknown";

/** Take up the session this browser's refresh cookie names though nothing here holds its token — a sign-in whose answer never reached the page may still have set the cookie. */
export function resumeSession(): Promise<Resumed> {
  return exclusively(async () => {
    const res = await post();
    if (res?.status === 401) return "none";
    if (!res?.ok) return "unknown";
    const grant = (await res.json().catch(() => null)) as { token: string; session_expires_at: string } | null;
    if (!grant) return "unknown";
    writeLocalSession(grant.token, grant.session_expires_at);
    return "held";
  });
}

async function exclusively<T>(work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? await locks.request(REFRESH_LOCK, work) : await work();
}

function post(): Promise<Response | null> {
  return fetch(REFRESH_URL, { method: "POST", credentials: "include" }).catch(() => null);
}

async function renew(stale: string): Promise<Renewal> {
  const current = readLocalSession();
  if (!current) return { kind: "ended" };
  // Another tab renewed it while this one waited for the lock.
  if (current !== stale && !dueForRefresh()) return { kind: "renewed", token: current };
  // A rotation whose answer was lost is answered again for a while, so one more try recovers it.
  const res = (await post()) ?? (await post());
  if (!res) return { kind: "unavailable", status: null, body: null };
  if (res.status === 401) {
    clearLocalSession();
    return { kind: "ended" };
  }
  if (!res.ok) return { kind: "unavailable", status: res.status, body: await res.json().catch(() => null) };
  const grant = (await res.json()) as { token: string; session_expires_at: string };
  writeLocalSession(grant.token, grant.session_expires_at);
  return { kind: "renewed", token: grant.token };
}

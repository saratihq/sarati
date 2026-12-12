import { apiBaseUrl } from "@/lib/config";
import { clearLocalSession, localSessionExpiresAt, readLocalSession, writeLocalSession } from "@/lib/localSession";

const REFRESH_URL = `${apiBaseUrl}/api/auth/session/refresh`;

/** How long before its access token lapses this browser renews it, so a request never carries one about to. */
export const REFRESH_AHEAD_MS = 2 * 60_000;

/** One renewal at a time across this browser's tabs: each renewal rotates the refresh cookie they share. */
const REFRESH_LOCK = "sarati-session-refresh";

let inFlight: Promise<string | null> | null = null;

/** Whether the stored access token lapses within {@link REFRESH_AHEAD_MS}. */
export function dueForRefresh(): boolean {
  const lapses = localSessionExpiresAt();
  return lapses !== null && lapses - Date.now() < REFRESH_AHEAD_MS;
}

/** A fresh access token in place of `stale`; null once the session has ended, which forgets it here. */
export function refreshSession(stale: string): Promise<string | null> {
  inFlight ??= exclusively(() => renew(stale)).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function exclusively(work: () => Promise<string | null>): Promise<string | null> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? await locks.request(REFRESH_LOCK, work) : await work();
}

async function renew(stale: string): Promise<string | null> {
  const current = readLocalSession();
  if (!current) return null;
  // Another tab renewed it while this one waited for the lock.
  if (current !== stale && !dueForRefresh()) return current;
  const res = await fetch(REFRESH_URL, { method: "POST", credentials: "include" }).catch(() => null);
  // Unreachable, throttled or refused as cross-site: the request it was for reports its own failure.
  if (!res || (!res.ok && res.status !== 401)) return current;
  if (res.status === 401) {
    clearLocalSession();
    return null;
  }
  const grant = (await res.json()) as { token: string; session_expires_at: string };
  writeLocalSession(grant.token, grant.session_expires_at);
  return grant.token;
}

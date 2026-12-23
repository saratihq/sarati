import { dropConnectOffer } from "@/lib/signInProviders";

// The session's access token, a cookie so src/proxy.ts can gate routes; it lives as long as the session, the token inside renewing itself.
export const LOCAL_SESSION_COOKIE = "orchestr_local_session";

/** The stored local session token, or null when this instance signs in another way. */
export function readLocalSession(): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${LOCAL_SESSION_COOKIE}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

/** Persist an access token until its session ends; an unparseable `sessionExpiresAt` degrades to a browser-session cookie. */
export function writeLocalSession(token: string, sessionExpiresAt: string): void {
  if (typeof document === "undefined") return;
  const ttl = Math.floor((Date.parse(sessionExpiresAt) - Date.now()) / 1000);
  const age = Number.isFinite(ttl) && ttl > 0 ? `; Max-Age=${ttl}` : "";
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${LOCAL_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; SameSite=Lax${age}${secure}`;
}

/** Forget this browser's session, and the offer a sign-in left for whoever held it. */
export function clearLocalSession(): void {
  if (typeof document === "undefined") return;
  document.cookie = `${LOCAL_SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
  dropConnectOffer();
}

type Claim = "sub" | "sid" | "method" | "exp";

const sessionClaim = (name: Claim): unknown => claimIn(readLocalSession(), name);

function claimIn(token: string | null, name: Claim): unknown {
  if (!token) return null;
  try {
    const b64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload: unknown = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
    return (payload as Record<string, unknown>)[name];
  } catch {
    return null;
  }
}

const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The signed-in user id, read (not trusted) off the session token — the service verifies every call. */
export function localSessionUserId(): string | null {
  return asString(sessionClaim("sub"));
}

/** Whose access token this is, read (not trusted) off it; null for one it cannot read. */
export const accountOf = (token: string): string | null => asString(claimIn(token, "sub"));

/** Whether two access tokens are the same account's; never for one it cannot read. */
export function sameAccount(one: string, other: string): boolean {
  const user = accountOf(one);
  return user !== null && user === accountOf(other);
}

/** The session the stored token names, read (not trusted) off it. */
export function localSessionId(): string | null {
  return sessionIdOf(readLocalSession());
}

/** The session an access token names, read (not trusted) off it. */
export function sessionIdOf(token: string | null): string | null {
  return asString(claimIn(token, "sid"));
}

/** How the session was signed in — `oidc` for single sign-on — read for display only. */
export function localSessionMethod(): string | null {
  return asString(sessionClaim("method"));
}

/** When the stored access token lapses, in epoch milliseconds, or null without a readable one. */
export function localSessionExpiresAt(): number | null {
  const exp = sessionClaim("exp");
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
}

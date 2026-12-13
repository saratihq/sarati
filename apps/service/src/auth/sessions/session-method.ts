import type { EnvConfig } from '../../config/env.config';

/** How a session's holder signed in; `method` and `idp` are written into its row and every token it issues, `idp` being the provider's issuer key. */
export type SessionMethod = { method: 'password' } | { method: 'oidc'; idp: string };

/** Which sign-in methods this instance accepts sessions from. */
export interface SessionDoors {
  passwords: boolean;
  /** The issuer key of every provider configured to sign in through. */
  issuers: ReadonlySet<string>;
}

/** The sign-in methods whose sessions this instance accepts, read from its configuration. */
export function sessionDoorsOf(env: EnvConfig): SessionDoors {
  return { passwords: env.localAuthEnabled, issuers: new Set(env.signInProviders.map((p) => p.issuerKey)) };
}

/** Whether this instance accepts any session at all. */
export function anyDoorOpen(doors: SessionDoors): boolean {
  return doors.passwords || doors.issuers.size > 0;
}

/** Why this instance refuses a session signed in this way, or null when it accepts it. */
export function sessionRefusal(via: SessionMethod, doors: SessionDoors): string | null {
  if (via.method === 'password') {
    return doors.passwords ? null : 'a password session, and password sign-in is off (LOCAL_AUTH_ENABLED)';
  }
  if (doors.issuers.size === 0) return 'a provider session, and no sign-in provider is configured';
  return doors.issuers.has(via.idp)
    ? null
    : 'a provider session from an issuer no configured provider signs in with';
}

/** A session method from its stored `method` and `idp`, or null for a shape this build does not know. */
export function methodOf(method: unknown, idp: unknown): SessionMethod | null {
  if (method === 'password') return { method: 'password' };
  if (method === 'oidc' && typeof idp === 'string' && idp) return { method: 'oidc', idp };
  return null;
}

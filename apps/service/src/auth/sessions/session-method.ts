import type { EnvConfig } from '../../config/env.config';

/** How a session's holder signed in; `method` and `idp` are written into its row and every token it issues. */
export type SessionMethod = { method: 'password' } | { method: 'oidc'; idp: string };

/** Which sign-in methods this instance accepts sessions from. */
export interface SessionDoors {
  passwords: boolean;
  /** The configured OIDC issuer while single sign-on is on, else null. */
  ssoIssuer: string | null;
}

/** The sign-in methods whose sessions this instance accepts, read from its configuration. */
export function sessionDoorsOf(env: EnvConfig): SessionDoors {
  return { passwords: env.localAuthEnabled, ssoIssuer: env.oidcSignInEnabled ? env.oidcIssuer : null };
}

/** Why this instance refuses a session signed in this way, or null when it accepts it. */
export function sessionRefusal(via: SessionMethod, doors: SessionDoors): string | null {
  if (via.method === 'password') {
    return doors.passwords ? null : 'a password session, and password sign-in is off (LOCAL_AUTH_ENABLED)';
  }
  if (doors.ssoIssuer === null) return 'a single sign-on session, and single sign-on is off';
  return via.idp === doors.ssoIssuer
    ? null
    : 'a single sign-on session from an issuer other than OIDC_ISSUER';
}

/** A session method from its stored `method` and `idp`, or null for a shape this build does not know. */
export function methodOf(method: unknown, idp: unknown): SessionMethod | null {
  if (method === 'password') return { method: 'password' };
  if (method === 'oidc' && typeof idp === 'string' && idp) return { method: 'oidc', idp };
  return null;
}

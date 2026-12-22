import { mintAccess } from './access-token';
import { type CarriesRefresh, REFRESH_COOKIE } from './refresh-cookie';
import type { SessionMethod } from './session-method';

/** An access token, when it expires, and when its session does. */
export interface AccessGrant {
  token: string;
  expires_at: string;
  session_expires_at: string;
}

/** A session just opened, confirmed or given a new id: an access token, plus the refresh cookie the response sets. */
export type IssuedSession = AccessGrant & CarriesRefresh;

/** The session row an access token and a refresh cookie are issued for. */
export interface SessionToIssue {
  id: string;
  userId: string;
  via: SessionMethod;
  authenticatedAt: Date;
  expiresAt: Date;
}

/** An access token for `session`, with no refresh cookie. */
export async function accessTo(session: SessionToIssue, serverSecret: string): Promise<AccessGrant> {
  const { token, expiresAt } = await mintAccess(
    {
      sessionId: session.id,
      userId: session.userId,
      via: session.via,
      authenticatedAt: new Date(session.authenticatedAt),
    },
    serverSecret,
  );
  return { token, expires_at: expiresAt, session_expires_at: new Date(session.expiresAt).toISOString() };
}

/** An access token for `session`, and the refresh cookie carrying `refreshSecret`. */
export async function issueSession(
  session: SessionToIssue,
  refreshSecret: string,
  serverSecret: string,
): Promise<IssuedSession> {
  return {
    ...(await accessTo(session, serverSecret)),
    [REFRESH_COOKIE]: { value: `${session.id}.${refreshSecret}`, expiresAt: new Date(session.expiresAt) },
  };
}

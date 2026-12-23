import { newId } from '../../database/ids';
import type { Sql } from '../../database/sql-port';
import { recordSessionsRevoked } from '../account-events';
import { type IssuedSession, issueSession } from './issued-session';
import { newRefreshSecret } from './refresh-cookie';
import { methodOf } from './session-method';

/** Why a session ended, as its row records it (persisted). */
export type RevokeReason =
  | 'signed_out'
  | 'revoked'
  | 'others_revoked'
  | 'password_changed'
  | 'password_reset'
  | 'refresh_reuse'
  | 'operator'
  | 'provider_disconnected';

/** What a session row is (persisted): a session, a sign-in waiting for its second factor, or a row a release without two-step opened, which this build never accepts. */
export type SessionState = 'active' | 'pending_second_factor' | 'earlier_release';

/** A session row an act ended: what it was, and when it signed in, which its new id leaves as it was. */
export interface EndedRow {
  state: SessionState;
  created_at: Date;
}

/** SQL true while the session row `alias` has not ended: what every ending ends, a sign-in still waiting for its second factor included. */
export function liveSessionSql(alias: string): string {
  return `${alias}.revoked_at IS NULL AND ${alias}.expires_at > now()`;
}

/** SQL true while the session row `alias` is a session a request may be signed in by (constitution row 33). */
export function acceptedSessionSql(alias: string): string {
  return `${liveSessionSql(alias)} AND ${alias}.state = 'active'`;
}

/** An accepted session's opening, to the microsecond in `opened_at`: which neither a renewal nor a new id changes; the provider it was opened through, null for a password; and the device it was last renewed from. */
export interface OpenedSession {
  opened_at: string;
  signed_in_at: Date;
  idp: string | null;
  user_agent: string | null;
}

/** How the accepted session `sessionId` was opened; null once it has ended. */
export async function openedSessionOf(sql: Sql, sessionId: string): Promise<OpenedSession | null> {
  const [session] = await sql<OpenedSession>(
    `SELECT (extract(epoch FROM s.created_at) * 1000000)::bigint::text AS opened_at,
            s.created_at AS signed_in_at, s.idp, s.user_agent
       FROM auth_sessions s WHERE s.id = $1 AND ${acceptedSessionSql('s')}`,
    [sessionId],
  );
  return session ?? null;
}

/** Hold the accepted session `sessionId` of `userId` for the caller's transaction, under a lock every ending of it and the new id {@link endOtherSessions} gives it wait for; false once it has ended. A writer that keeps a session takes it after its account's row (constitution rows 20 and 30). */
export async function holdKeptSession(sql: Sql, userId: string, sessionId: string): Promise<boolean> {
  const held = await sql(
    `SELECT 1 FROM auth_sessions kept WHERE kept.id = $1 AND kept.user_id = $2 AND ${acceptedSessionSql('kept')} FOR UPDATE`,
    [sessionId, userId],
  );
  return held.length > 0;
}

/** Record the active sessions among `ended`, which one act ended for `reason`, in the transaction ending them, unless its holder signed out; how many they are. */
export async function recordEndings(
  sql: Sql,
  userId: string,
  ended: readonly EndedRow[],
  reason: RevokeReason,
): Promise<number> {
  const signedIn = ended.filter((row) => row.state === 'active').map((row) => row.created_at);
  if (signedIn.length > 0 && reason !== 'signed_out')
    await recordSessionsRevoked(sql, userId, signedIn, reason);
  return signedIn.length;
}

/** End every live row of `userId`, a sign-in waiting for its second factor included — only those `openedBy` opened, when given — in the caller's transaction; how many active sessions it ended. An act that keeps one is {@link endOtherSessions}. */
export function revokeSessions(
  sql: Sql,
  userId: string,
  reason: RevokeReason,
  openedBy: string | null = null,
): Promise<number> {
  return endLiveRows(sql, { userId, reason, openedBy, but: null });
}

/** The one session an act keeps, as the browser that asked must now hold it, and how many active sessions the act ended. */
export interface OthersEnded {
  ended: number;
  kept: IssuedSession;
}

/** End every live row of `userId` but the accepted session `keep` — only those `openedBy` opened, when given — in the caller's transaction, under its account's row, and give the session kept a new id and a new refresh secret, so every copy of the access token and the cookie it had until now is refused at once; null, having changed nothing, once `keep` has ended. The only way to end the other sessions and keep one (constitution row 30). */
export async function endOtherSessions(
  sql: Sql,
  act: { userId: string; keep: string; reason: RevokeReason; openedBy?: string; secretKey: string },
): Promise<OthersEnded | null> {
  const { userId, keep, reason, openedBy = null, secretKey } = act;
  const id = newId();
  const refresh = newRefreshSecret(id, secretKey);
  // A re-verification under way at a provider follows the session to its new id, in the one statement its foreign key allows.
  const [row] = await sql<{ method: string; idp: string | null; authenticated_at: Date; expires_at: Date }>(
    `WITH kept AS (
       UPDATE auth_sessions s
          SET id = $3::uuid, refresh_hash = $4, previous_refresh_hash = NULL, previous_authenticated_at = NULL,
              rotated_at = now()
        WHERE s.id = $1::uuid AND s.user_id = $2 AND ${acceptedSessionSql('s')}
       RETURNING s.method, s.idp, s.authenticated_at, s.expires_at),
     reverifying AS (
       UPDATE oidc_login_states SET session_id = $3::uuid
        WHERE session_id = $1::uuid AND EXISTS (SELECT 1 FROM kept))
     SELECT method, idp, authenticated_at, expires_at FROM kept`,
    [keep, userId, id, refresh.hash],
  );
  const via = row && methodOf(row.method, row.idp);
  if (!row || !via) return null;
  const ended = await endLiveRows(sql, { userId, reason, openedBy, but: id });
  const session = { id, userId, via, authenticatedAt: row.authenticated_at, expiresAt: row.expires_at };
  return { ended, kept: await issueSession(session, refresh.secret, secretKey) };
}

async function endLiveRows(
  sql: Sql,
  rows: { userId: string; reason: RevokeReason; openedBy: string | null; but: string | null },
): Promise<number> {
  const ended = await sql<EndedRow>(
    `WITH ended AS (
       UPDATE auth_sessions s SET revoked_at = now(), revoked_reason = $2
        WHERE s.user_id = $1 AND ${liveSessionSql('s')} AND s.id IS DISTINCT FROM $3::uuid
          AND ($4::text IS NULL OR s.idp = $4::text)
       RETURNING s.state, s.created_at)
     SELECT state, created_at FROM ended`,
    [rows.userId, rows.reason, rows.but, rows.openedBy],
  );
  return recordEndings(sql, rows.userId, ended, rows.reason);
}

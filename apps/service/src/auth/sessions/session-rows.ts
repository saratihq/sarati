import type { Sql } from '../../database/sql-port';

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

/** SQL true while the session row `alias` has not ended: what every ending ends, a sign-in still waiting for its second factor included. */
export function liveSessionSql(alias: string): string {
  return `${alias}.revoked_at IS NULL AND ${alias}.expires_at > now()`;
}

/** SQL true while the session row `alias` is a session a request may be signed in by (constitution row 33). */
export function acceptedSessionSql(alias: string): string {
  return `${liveSessionSql(alias)} AND ${alias}.state = 'active'`;
}

/** Hold the accepted session `sessionId` of `userId` for the caller's transaction, under a share lock every ending of it waits for; false once it has ended. A writer that keeps a session takes it after its account's row (constitution rows 20 and 30). */
export async function holdKeptSession(sql: Sql, userId: string, sessionId: string): Promise<boolean> {
  const held = await sql(
    `SELECT 1 FROM auth_sessions kept WHERE kept.id = $1 AND kept.user_id = $2 AND ${acceptedSessionSql('kept')} FOR SHARE`,
    [sessionId, userId],
  );
  return held.length > 0;
}

/** End every live row of `userId`, a sign-in waiting for its second factor included, but `exceptSessionId` — only those `openedBy` opened, when given — in the caller's transaction; how many active sessions it ended. */
export async function revokeSessions(
  sql: Sql,
  userId: string,
  reason: RevokeReason,
  exceptSessionId: string | null = null,
  openedBy: string | null = null,
): Promise<number> {
  const [row] = await sql<{ n: number }>(
    `WITH ended AS (
       UPDATE auth_sessions s SET revoked_at = now(), revoked_reason = $2
        WHERE s.user_id = $1 AND ${liveSessionSql('s')} AND s.id IS DISTINCT FROM $3::uuid
          AND ($4::text IS NULL OR s.idp = $4::text)
       RETURNING s.state)
     SELECT count(*) FILTER (WHERE state = 'active')::int AS n FROM ended`,
    [userId, reason, exceptSessionId, openedBy],
  );
  return row?.n ?? 0;
}

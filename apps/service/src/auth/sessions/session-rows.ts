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

/** SQL true while the session row `alias` can still be used. */
export function liveSessionSql(alias: string): string {
  return `${alias}.revoked_at IS NULL AND ${alias}.expires_at > now()`;
}

/** SQL true while `sessionSql` names a live session of the account `userSql`. */
export function liveSessionOfSql(userSql: string, sessionSql: string): string {
  return `EXISTS (SELECT 1 FROM auth_sessions ls WHERE ls.id = ${sessionSql} AND ls.user_id = ${userSql} AND ${liveSessionSql('ls')})`;
}

/** End every live session of `userId` but `exceptSessionId` — only those `openedBy` opened, when given — in the caller's transaction; how many it ended. */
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
       RETURNING 1)
     SELECT count(*)::int AS n FROM ended`,
    [userId, reason, exceptSessionId, openedBy],
  );
  return row?.n ?? 0;
}

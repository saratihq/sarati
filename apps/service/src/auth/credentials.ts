import { liveAccountSql } from '../accounts/deleted-user';
import { ADMISSION_LOCK_SPACE } from '../database/advisory-lock-spaces';
import type { Sql } from '../database/sql-port';
import { personalOrgIdSql } from '../orgs/orgs.service';
import { revokeSessions } from './sessions/session-rows';

/** Who set a password, as its `user.password_changed` event records it. */
export type PasswordWriter = 'operator';

/** Set `userId`'s password hash in the caller's transaction and end every session it has; false when the account is gone or deleted. The one writer of an existing account's `users.hashed_password` (constitution row 30). */
export async function writePassword(
  sql: Sql,
  userId: string,
  hashedPassword: string,
  via: PasswordWriter,
): Promise<boolean> {
  await sql('SELECT pg_advisory_xact_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
  const [account] = await sql<{ id: string }>(
    `SELECT u.id FROM users u WHERE u.id = $1 AND ${liveAccountSql('u')} FOR NO KEY UPDATE`,
    [userId],
  );
  if (!account) return false;
  await sql(
    `WITH written AS (UPDATE users SET hashed_password = $2, updated_at = now() WHERE id = $1 RETURNING id)
     SELECT id FROM written`,
    [userId, hashedPassword],
  );
  await revokeSessions(sql, userId, 'password_changed');
  await sql(
    `WITH emitted AS (
       INSERT INTO domain_events (id, org_id, actor_user_id, actor_type, type, subject_type, subject_id, payload, created_at)
       VALUES (gen_random_uuid(), ${personalOrgIdSql('$1::uuid')}, $1, 'system', 'user.password_changed', 'user', $1,
               json_build_object('via', $2::text), now())
       RETURNING id)
     SELECT id FROM emitted`,
    [userId, via],
  );
  return true;
}

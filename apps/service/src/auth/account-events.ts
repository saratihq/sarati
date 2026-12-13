import type { Sql } from '../database/sql-port';
import { personalOrgIdSql } from '../orgs/orgs.service';

/** Record `type` about `userId` in its personal workspace, in the caller's transaction; the payload names no address. */
export async function emitAccountEvent(
  sql: Sql,
  userId: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await sql(
    `WITH emitted AS (
       INSERT INTO domain_events (id, org_id, actor_user_id, actor_type, type, subject_type, subject_id, payload, created_at)
       VALUES (gen_random_uuid(), ${personalOrgIdSql('$1::uuid')}, $1, 'system', $2, 'user', $1, $3::json, now())
       RETURNING id)
     SELECT id FROM emitted`,
    [userId, type, JSON.stringify(payload)],
  );
}

import type { OrgRole } from '../database/entities/organization.entity';
import type { Sql } from '../database/sql-port';

/** A member row a leave is judged on. */
export interface LeaveRow {
  user_id: string;
  role: OrgRole;
}

/** The org's owner rows and the members `userIds`, user-id ordered; with `lock`, taken FOR UPDATE and then read again, so an owner a write it waited on promoted is counted: every leave, removal, role change, transfer and account deletion holds them, so two of them never both count an owner the other is taking away (constitution row 20). */
export async function leaveRows(
  sql: Sql,
  orgId: string,
  userIds: string[],
  lock = true,
): Promise<LeaveRow[]> {
  const read = (suffix: string): Promise<LeaveRow[]> =>
    sql<LeaveRow>(
      `SELECT user_id, role FROM org_members
        WHERE org_id = $1 AND (role = 'owner' OR user_id = ANY($2::uuid[]))
        ORDER BY user_id${suffix}`,
      [orgId, userIds],
    );
  if (!lock) return read('');
  await read(' FOR UPDATE');
  return read('');
}

/** Whether `userId` is the only owner among rows {@link leaveRows} read. */
export function isLastOwner(rows: readonly LeaveRow[], userId: string): boolean {
  const owners = rows.filter((row) => row.role === 'owner');
  return owners.length <= 1 && owners.some((row) => row.user_id === userId);
}

/** Connections that would strand the org's environments if `userId` left: their active cluster connections there, and any filling one of its slots. */
export async function strandedConnections(sql: Sql, orgId: string, userId: string): Promise<number> {
  const [row] = await sql<{ count: number }>(
    `SELECT COUNT(DISTINCT c.id)::int AS count
       FROM connections c
      WHERE c.user_id = $2
        AND (
          (c.org_id = $1 AND c.status = 'active')
          OR EXISTS (
            SELECT 1
              FROM environment_connections ec
              JOIN environments e ON e.id = ec.environment_id
             WHERE ec.connection_id = c.id AND e.org_id = $1
          )
        )`,
    [orgId, userId],
  );
  return row?.count ?? 0;
}

/** Why somebody can't leave, be removed, become a member or delete their account while a workspace's environments run on `count` accounts of theirs, and what frees them; `own` when they are the one asking: what they can't do yet, and the workspace by name where it isn't the one they act in. */
export function strandedText(count: number, own?: { before: string; workspace?: string }): string {
  const one = count === 1;
  const used = `${own?.workspace ? `The environments of "${own.workspace}"` : "This workspace's environments"} use ${one ? 'an account' : `${count} accounts`} of ${own ? 'yours' : 'this person'}.`;
  const them = one ? 'it' : 'them';
  return own
    ? `${used} Before ${own.before}, an owner or admin replaces or removes ${them} under Integrations → Environments, or you disconnect ${them} under Integrations.`
    : `${used} Replace or remove ${one ? 'that account' : 'those accounts'} under Integrations → Environments first.`;
}

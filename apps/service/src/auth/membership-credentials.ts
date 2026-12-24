import type { Sql } from '../database/sql-port';
import { type Credential, type CredentialKind, recordCredentialsEnded } from './credential-events';

type Ended = Credential & { live: boolean };

const END_KEYS = `
  WITH ending AS MATERIALIZED (
         SELECT id FROM api_keys WHERE org_id = $1 AND ($2::uuid IS NULL OR user_id = $2) ORDER BY id FOR UPDATE),
       ended AS (
         DELETE FROM api_keys k USING ending WHERE k.id = ending.id
         RETURNING k.id, k.user_id, k.org_id, k.name,
                   k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at >= now()) AS live)
  SELECT * FROM ended`;

const END_AGENTS = `
  WITH ending AS MATERIALIZED (
         SELECT id FROM agent_grants WHERE org_id = $1 AND ($2::uuid IS NULL OR user_id = $2) ORDER BY id FOR UPDATE),
       ended AS (
         DELETE FROM agent_grants g USING ending WHERE g.id = ending.id
         RETURNING g.id, g.user_id, g.org_id, g.client_name AS name, g.client_id, g.code_redeemed_at IS NOT NULL AS live)
  SELECT * FROM ended`;

/** Delete the keys and agents `userId` holds in the workspace `orgId`, everyone's given null, and record each live one as ended, in the transaction ending those memberships and before it does: the foreign keys then take only one made in between, unrecorded (constitution row 24). */
export async function endCredentialsIn(sql: Sql, orgId: string, userId: string | null): Promise<void> {
  const record = (kind: CredentialKind, ended: Ended[]): Promise<void> =>
    recordCredentialsEnded(
      sql,
      kind,
      ended.filter((credential) => credential.live),
      'membership_ended',
    );
  // Keys before agents, each in id order, once the membership is locked (constitution row 20).
  await record('api_key', await sql<Ended>(END_KEYS, [orgId, userId]));
  await record('agent', await sql<Ended>(END_AGENTS, [orgId, userId]));
}

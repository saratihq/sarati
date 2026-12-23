import type { EntityManager } from 'typeorm';

import { type Credential, type CredentialEnd, recordCredentialsEnded } from '../auth/credential-events';
import { rawMutateReturning } from '../database/raw-query';
import { sqlOver } from '../database/sql-port';

/** Delete the agents (`agent_grants g`) `which` names, their codes and tokens with them, and record each that ever connected as ended for `reason`, in the caller's transaction; how many it deleted. */
export async function disconnectAgents(
  em: EntityManager,
  which: string,
  params: unknown[],
  reason: CredentialEnd,
): Promise<number> {
  const gone = await rawMutateReturning<Credential & { connected: boolean }>(
    em,
    `DELETE FROM agent_grants g WHERE ${which}
     RETURNING g.id, g.user_id, g.org_id, g.client_id, g.client_name AS name, g.code_redeemed_at IS NOT NULL AS connected`,
    params,
  );
  const connected = gone.filter((agent) => agent.connected);
  await recordCredentialsEnded(sqlOver(em), 'agent', connected, reason);
  return gone.length;
}

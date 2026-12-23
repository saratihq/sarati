import type { EntityManager } from 'typeorm';

import { rawMutate } from '../database/raw-query';
import { REFRESH_GRACE_S } from './agent-grants.service';
import { disconnectAgents } from './disconnect-agents';

const ENDED_AGENTS = `(g.code_redeemed_at IS NULL AND g.code_expires_at < now())
       OR (g.code_redeemed_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM agent_tokens t WHERE t.grant_id = g.id AND t.expires_at >= now()))`;

const SWEEPS = [
  'DELETE FROM agent_oauth_requests WHERE expires_at < now()',
  'DELETE FROM agent_tokens WHERE expires_at < now()',
  `UPDATE agent_tokens SET successor_sealed = NULL
    WHERE successor_sealed IS NOT NULL AND used_at < now() - make_interval(secs => ${REFRESH_GRACE_S})`,
  `DELETE FROM agent_oauth_clients c
    WHERE c.created_at < now() - CASE WHEN c.granted_at IS NULL THEN interval '24 hours' ELSE interval '30 days' END
      AND NOT EXISTS (SELECT 1 FROM agent_grants g WHERE g.client_id = c.client_id)
      AND NOT EXISTS (SELECT 1 FROM agent_oauth_requests r WHERE r.client_id = c.client_id)`,
];

/** Deletes requests nobody answered, agents whose code was never redeemed or whose every token has expired, expired tokens, sealed pairs past their grace, and registered clients with no agent: a day after registering when never approved, 30 days when once approved. */
export async function sweepAgentSignIn(em: EntityManager): Promise<void> {
  await em.transaction(async (tx) => {
    await disconnectAgents(tx, ENDED_AGENTS, [], 'expired');
  });
  for (const sweep of SWEEPS) await rawMutate(em, sweep);
}

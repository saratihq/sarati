import type { EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { rawQuery } from '../database/raw-query';

/** Whether the workspace `orgSql` names has its agents turned off, in SQL. */
export function agentsPausedSql(orgSql: string): string {
  return `EXISTS (SELECT 1 FROM organizations paused WHERE paused.id = ${orgSql} AND paused.agents_paused)`;
}

/** The name of the workspace `orgId` while its agents are turned off, null while they may work: asked of every request one of them makes (constitution row 24), and before one is let in. */
export async function pausedWorkspace(em: EntityManager, orgId: string): Promise<string | null> {
  const [off] = await rawQuery<{ name: string }>(
    em,
    'SELECT name FROM organizations WHERE id = $1 AND agents_paused',
    [orgId],
  );
  return off?.name ?? null;
}

/** What a person approving an agent for the workspace `name` is told meanwhile. */
export const noAgentLetIn = (name: string): DomainError =>
  new DomainError(
    `An owner or admin of ${name} has turned assistants off there, so none can be let in.`,
    403,
    {
      code: 'agents_paused',
    },
  );

/** What an agent of the workspace `name` is told meanwhile, worded so that it can repeat it to its person. */
export const agentsPaused = (name: string): DomainError =>
  new DomainError(
    `An owner or admin of ${name} has turned assistants off there. This one works again once they are turned back on.`,
    403,
    { code: 'agents_paused' },
  );

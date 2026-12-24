import type { EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { rawQuery } from '../database/raw-query';
import { rolesThatMay } from '../policy/policy.service';
import { madeByTheirAgent, type BroughtVersion, type VersionMaker } from '../workflows/version-history';

/** The roles that may decide a review: approving one takes the right to write its workflow. */
export const REVIEWER_ROLES = rolesThatMay('write');

/** What decides who may approve a review: who opened it, and who made each version it brings. */
export interface Proposed {
  authorId: string;
  makers: readonly VersionMaker[];
}

/** Why somebody may not approve a review while anybody else can. */
export type ApprovalStop = 'own_agents_work' | 'self_approval_blocked';

const STOPPED: Record<ApprovalStop, string> = {
  own_agents_work:
    'Your agent or API key made part of this change, so someone else needs to approve it. You can still request changes',
  self_approval_blocked: 'Your own review needs someone else to approve it',
};

const CHANGED_IT_LAST =
  'Everybody’s work is in this change and you changed it last, so someone else needs to approve it. You can still request changes';

/** What stops `personId` from approving: a version their own agent or key made, or having opened it, unless it holds an agent's or key's work and nothing of theirs (constitution #15). */
export function approvalStop(personId: string, { authorId, makers }: Proposed): ApprovalStop | null {
  if (madeByTheirAgent(personId, makers)) return 'own_agents_work';
  if (personId !== authorId) return null;
  const onlyOthersWork = makers.every((maker) => maker.personId !== null && maker.personId !== authorId);
  return onlyOthersWork && makers.some((maker) => maker.byCredential) ? null : 'self_approval_blocked';
}

/**
 * Refuses `reviewerId`'s approval while somebody whom nothing stops could give it; where everybody is stopped, only
 * whoever made the `lastChange` still waits for somebody else. Answers whether the approval stands because everybody
 * else who may approve is stopped too; nobody alone in a workspace is told so.
 */
export async function assertMayApprove(
  em: EntityManager,
  orgId: string | null,
  reviewerId: string,
  proposed: Proposed,
  lastChange: () => Promise<Pick<BroughtVersion, 'personId'> | null>,
): Promise<{ nobodyElseCould: boolean }> {
  const stop = approvalStop(reviewerId, proposed);
  if (!stop) return { nobodyElseCould: false };
  const others = await rawQuery<{ id: string }>(
    em,
    `SELECT u.id FROM org_members m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND m.role = ANY($2::text[]) AND u.id <> $3 AND u.deleted_at IS NULL`,
    [orgId, REVIEWER_ROLES, reviewerId],
  );
  if (others.some(({ id }) => !approvalStop(id, proposed))) {
    throw new DomainError(STOPPED[stop], 409, { code: stop });
  }
  if (others.length === 0) return { nobodyElseCould: false };
  const last = await lastChange();
  if (last && (last.personId ?? proposed.authorId) === reviewerId) {
    throw new DomainError(CHANGED_IT_LAST, 409, { code: 'changed_it_last' });
  }
  return { nobodyElseCould: true };
}

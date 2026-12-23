import { In, Not, type EntityManager } from 'typeorm';

import {
  ENDED_REVIEW_STATUSES,
  WorkflowReviewEntity,
  type ReviewApprovalEntity,
  type ReviewStatus,
} from '../database/entities/review.entity';
import { rawQuery } from '../database/raw-query';
import { rolesThatMay } from '../policy/policy.service';
import { madeByTheirAgent, makersBrought } from '../workflows/version-history';

/** The roles that may decide a review: approving one takes the right to write its workflow. */
export const REVIEWER_ROLES = rolesThatMay('write');

/** A reviewer's decision that still counts on a review. */
export interface StandingDecision {
  approvalId: string;
  reviewerId: string;
  decision: 'approved' | 'rejected';
  reviewerName: string | null;
  /** Whether the review's own author made it. */
  byAuthor: boolean;
  /** A request for changes on a review that holds what its maker's own agent or key made. */
  onOwnAgentsWork: boolean;
  /** The source head it was made on; null when it was made before approvals recorded one. */
  sourceVersionId: string | null;
}

/** What a review's decisions come to: the ones that stand, and whose request for changes somebody else's approval answered. */
export interface Decided {
  standing: StandingDecision[];
  answered: ReadonlySet<string>;
}

/** A review nobody has merged or closed, read by the decisions that stand on it. */
export interface LiveReview {
  id: string;
  title: string;
  status: ReviewStatus;
  decisions: StandingDecision[];
}

/**
 * The decisions that stand on each review (constitution #15): each reviewer's latest, while they are in the
 * workflow's workspace and may still decide a review there. A request for changes by the author, or on what its
 * maker's own agent or key made, stands only until someone else approves after it: they may not approve themselves.
 */
export async function standingDecisions(
  em: EntityManager,
  reviewIds: string[],
): Promise<Map<string, StandingDecision[]>> {
  return new Map([...(await decidedOn(em, reviewIds))].map(([id, { standing }]) => [id, standing]));
}

/** {@link standingDecisions} of one review, with whose request for changes was answered. */
export async function decidedOnReview(em: EntityManager, reviewId: string): Promise<Decided> {
  return (await decidedOn(em, [reviewId])).get(reviewId)!;
}

async function decidedOn(
  em: EntityManager,
  reviewIds: string[],
): Promise<Map<string, { standing: StandingDecision[]; answered: Set<string> }>> {
  const rows = await rawQuery<{
    id: string;
    review_id: string;
    reviewer_id: string;
    decision: StandingDecision['decision'];
    reviewer_name: string | null;
    by_author: boolean;
    source_version_id: string | null;
    source_head: string | null;
    target_head: string | null;
    answered: boolean;
  }>(
    em,
    `WITH latest AS (
       SELECT DISTINCT ON (a.review_id, a.reviewer_id)
              a.id, a.review_id, a.reviewer_id, a.decision, a.source_version_id, a.created_at,
              u.name AS reviewer_name, a.reviewer_id = r.author_id AS by_author,
              COALESCE(merged.merge_parent_id, source.head_version_id) AS source_head,
              COALESCE(merged.parent_id, target.head_version_id) AS target_head
         FROM review_approvals a
         JOIN workflow_reviews r ON r.id = a.review_id
         JOIN workflows w ON w.id = r.workflow_id
         JOIN users u ON u.id = a.reviewer_id
         LEFT JOIN workflow_branches source ON source.id = r.source_branch_id
         LEFT JOIN workflow_branches target ON target.id = r.target_branch_id
         LEFT JOIN workflow_versions merged ON merged.id = r.merged_version_id
        WHERE a.review_id = ANY($1::uuid[]) AND a.decision <> 'commented'
          AND (r.status::text = ANY($2::text[])
               OR (u.deleted_at IS NULL
                   AND (w.org_id IS NULL OR EXISTS (
                     SELECT 1 FROM org_members m WHERE m.org_id = w.org_id AND m.user_id = a.reviewer_id
                        AND m.role = ANY($3::text[])))))
        ORDER BY a.review_id, a.reviewer_id, a.created_at DESC NULLS LAST, (a.decision = 'rejected') DESC
     )
     SELECT own.*, own.decision = 'rejected' AND EXISTS (
              SELECT 1 FROM latest other
               WHERE other.review_id = own.review_id AND other.reviewer_id <> own.reviewer_id
                 AND other.decision = 'approved' AND other.created_at > own.created_at) AS answered
       FROM latest own
      ORDER BY own.created_at`,
    [reviewIds, [...ENDED_REVIEW_STATUSES], REVIEWER_ROLES],
  );
  const decided = new Map(
    reviewIds.map((id) => [id, { standing: [] as StandingDecision[], answered: new Set<string>() }]),
  );
  for (const row of rows) {
    const onOwnAgentsWork =
      row.decision === 'rejected' &&
      !row.by_author &&
      madeByTheirAgent(row.reviewer_id, await makersBrought(em, row.source_head, row.target_head));
    const { standing, answered } = decided.get(row.review_id)!;
    if (row.answered && (row.by_author || onOwnAgentsWork)) {
      answered.add(row.reviewer_id);
      continue;
    }
    standing.push({
      approvalId: row.id,
      reviewerId: row.reviewer_id,
      decision: row.decision,
      reviewerName: row.reviewer_name,
      byAuthor: row.by_author,
      onOwnAgentsWork,
      sourceVersionId: row.source_version_id,
    });
  }
  return decided;
}

/** `moved`: approved on an earlier source version; `unversioned`: approved before approvals recorded a version. */
export type StaleApproval = 'moved' | 'unversioned';

/** Why an approval given on `sourceVersionId` doesn't cover a source whose head is `headVersionId`; null when it does. */
export function staleness(
  sourceVersionId: string | null,
  headVersionId: string | null,
): StaleApproval | null {
  if (sourceVersionId === null) return 'unversioned';
  return sourceVersionId === headVersionId ? null : 'moved';
}

/** Why a decision no longer counts: stale, `replaced` by a later one, or `left`: its maker may no longer decide here. */
export type Lapse = StaleApproval | 'replaced' | 'left';

/** Why the `at`-th of a review's decisions, oldest first, counts no more; null while it does. `source` is given where an approval has to cover its head. */
export function lapseOf(
  decisions: ReadonlyArray<Pick<ReviewApprovalEntity, 'id' | 'reviewerId' | 'decision' | 'sourceVersionId'>>,
  at: number,
  { standing, answered }: Decided,
  authorId: string,
  source: { headVersionId: string | null } | null,
): Lapse | null {
  const { id, reviewerId, decision, sourceVersionId } = decisions[at]!;
  if (decision === 'commented') return null;
  if (standing.some((d) => d.approvalId === id)) {
    return decision === 'approved' && source ? staleness(sourceVersionId, source.headVersionId) : null;
  }
  const isReplaced =
    standing.some((d) => d.reviewerId === reviewerId) ||
    answered.has(reviewerId) ||
    (reviewerId === authorId &&
      decisions.slice(at + 1).some((d) => d.decision === 'approved' && d.reviewerId !== authorId));
  return isReplaced ? 'replaced' : 'left';
}

/** Whether a review was merged or closed, which keeps the decisions it ended with. */
export const isEnded = ({ status }: Pick<WorkflowReviewEntity, 'status'>): boolean =>
  (ENDED_REVIEW_STATUSES as readonly ReviewStatus[]).includes(status);

/** What its standing decisions make a review: rejected while one asks for changes, else approved once one approves; an ended review stays as it ended. */
export function reviewStatusOf(
  review: Pick<WorkflowReviewEntity, 'status'>,
  standing: readonly StandingDecision[],
): ReviewStatus {
  if (isEnded(review)) return review.status;
  if (standing.some((d) => d.decision === 'rejected')) return 'rejected';
  return standing.some((d) => d.decision === 'approved') ? 'approved' : 'open';
}

/** The reviews of `source` into `target` still under way: at most one, unless an earlier release opened more. */
export async function liveReviewsOf(
  em: EntityManager,
  workflowId: string,
  sourceBranchId: string,
  targetBranchId: string,
): Promise<LiveReview[]> {
  const reviews = await em.find(WorkflowReviewEntity, {
    where: { workflowId, sourceBranchId, targetBranchId, status: Not(In([...ENDED_REVIEW_STATUSES])) },
  });
  const standing = await standingDecisions(
    em,
    reviews.map((r) => r.id),
  );
  return reviews.map((review) => {
    const decisions = standing.get(review.id) ?? [];
    return { id: review.id, title: review.title, status: reviewStatusOf(review, decisions), decisions };
  });
}

/** Who asked for the changes a rejected review waits for, and what clears it. */
export function changesAskedFor(decisions: readonly StandingDecision[], source: string): string {
  const asked = decisions.filter((d) => d.decision === 'rejected');
  const reviewers = asked.filter((d) => !d.byAuthor && !d.onOwnAgentsWork);
  const names = new Intl.ListFormat('en').format(
    (reviewers.length > 0 ? reviewers : asked).map((d) => d.reviewerName || 'Someone'),
  );
  if (reviewers.length === 0)
    return `${names} asked for changes on their own ${asked.every((d) => d.byAuthor) ? 'review' : 'work'}. Fix '${source}' and get it approved`;
  const whom = reviewers.length === 1 ? 'them' : 'each of them';
  return `${names} asked for changes. Fix '${source}' and have ${whom} approve it`;
}

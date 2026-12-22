import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { In, Not, type DataSource, type EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { isIdShape, newId, now } from '../database/ids';
import {
  ReviewApprovalEntity,
  ReviewCommentEntity,
  WorkflowReviewEntity,
  type ApprovalDecision,
  type ReviewStatus,
} from '../database/entities/review.entity';
import { OrgMemberEntity } from '../database/entities/organization.entity';
import { UserEntity } from '../database/entities/user.entity';
import { WorkflowBranchEntity } from '../database/entities/workflow-branch.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { EventsService } from '../events/events.service';
import type { MergeResolution } from '../ir/merge';
import { BranchService, type ApprovalStanding, type MergePair } from './../workflows/branch.service';
import { eventPayloadOf } from '../workflows/example-workflow';
import { lockWorkflowForWrite } from '../workflows/workflow-row-lock';
import {
  liveReviewsOf,
  reviewStatusOf,
  standingDecisions,
  type LiveReview,
  type StandingDecision,
} from './standing-decisions';

const PG_LOCK_NOT_AVAILABLE = '55P03';

/** Machine code a caller can branch on, rather than matching prose. */
export const REVIEW_ALREADY_OPEN = 'review_already_open';

/** Machine code for a review of a branch whose every change the target already has. */
export const NOTHING_TO_REVIEW = 'nothing_to_review';

/** Why a second review of the same branches is refused, and the way on; the code and id ride the message too, for a caller that reads only that. */
function underWayMessage(review: LiveReview, source: string, target: string): string {
  return `${wayOn(review, source, `The review of '${source}' into '${target}'`)}, or close it to start over. (${REVIEW_ALREADY_OPEN}: review ${review.id})`;
}

function wayOn({ status, decisions }: LiveReview, source: string, review: string): string {
  if (status === 'approved') return `${review} is already approved. Merge that one`;
  if (status !== 'rejected') return `${review} is already open. Use that one`;
  const asked = decisions.filter((d) => d.decision === 'rejected');
  const reviewers = asked.filter((d) => !d.byAuthor);
  const names = new Intl.ListFormat('en').format(
    (reviewers.length > 0 ? reviewers : asked).map((d) => d.reviewerName || 'Someone'),
  );
  if (reviewers.length === 0)
    return `${review} is still under way: ${names} asked for changes on their own review. Fix '${source}' and get it approved`;
  const whom = reviewers.length === 1 ? 'them' : 'each of them';
  return `${review} is still under way: ${names} asked for changes. Fix '${source}' and have ${whom} approve it`;
}

/**
 * Reviews: one review under way per (source, target) pair, status derived from the decisions that stand
 * (constitution #15), merge under a FOR UPDATE NOWAIT lock, and every review id scoped to its workflow.
 */
@Injectable()
export class ReviewsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly branches: BranchService,
    private readonly events: EventsService,
  ) {}

  async createReview(
    workflowId: string,
    sourceBranchName: string,
    targetBranchName: string,
    title: string,
    authorId: string,
    description: string | null,
  ): Promise<WorkflowReviewEntity> {
    return this.dataSource.transaction(async (em) => {
      await lockWorkflowForWrite(em, workflowId);
      return this.createReviewIn(
        em,
        workflowId,
        sourceBranchName,
        targetBranchName,
        title,
        authorId,
        description,
      );
    });
  }

  /** Same create, inside the CALLER's transaction, which holds the workflow row. */
  async createReviewIn(
    em: EntityManager,
    workflowId: string,
    sourceBranchName: string,
    targetBranchName: string,
    title: string,
    authorId: string,
    description: string | null,
  ): Promise<WorkflowReviewEntity> {
    const { source, target } = await this.branches.lockBranchPair(
      em,
      workflowId,
      sourceBranchName,
      targetBranchName,
    );

    const [underWay] = await liveReviewsOf(em, workflowId, source.id, target.id);
    if (underWay) {
      throw new DomainError(underWayMessage(underWay, sourceBranchName, targetBranchName), 409, {
        code: REVIEW_ALREADY_OPEN,
        review_id: underWay.id,
      });
    }

    if (await this.targetHasSource(em, source, target)) {
      throw new DomainError(
        `'${sourceBranchName}' has no changes that '${targetBranchName}' doesn't already have — there is nothing to review.`,
        409,
        { code: NOTHING_TO_REVIEW },
      );
    }

    const review = em.create(WorkflowReviewEntity, {
      id: newId(),
      workflowId,
      sourceBranchId: source.id,
      targetBranchId: target.id,
      title,
      description,
      status: 'open',
      authorId,
      createdAt: now(),
      updatedAt: now(),
    });
    await em.save(WorkflowReviewEntity, review);

    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    await this.events.emit(em, {
      orgId: wf?.orgId ?? null,
      actorUserId: authorId,
      type: 'review.created',
      subjectType: 'review',
      subjectId: review.id,
      payload: eventPayloadOf(wf, { source: sourceBranchName, target: targetBranchName }),
    });
    return review;
  }

  async listReviews(
    workflowId: string,
    statusFilter: string | null,
  ): Promise<Array<Record<string, unknown>>> {
    const em = this.dataSource.manager;
    const reviews = await em.find(WorkflowReviewEntity, {
      where: { workflowId },
      order: { createdAt: 'DESC' },
    });
    const standing = await standingDecisions(
      em,
      reviews.map((r) => r.id),
    );

    const out: Array<Record<string, unknown>> = [];
    for (const review of reviews) {
      const decisions = standing.get(review.id) ?? [];
      if (statusFilter && reviewStatusOf(review, decisions) !== statusFilter) continue;
      out.push(await this.toSummary(review, decisions));
    }
    return out;
  }

  /** Fetch a review, enforcing that it belongs to the path's workflow. */
  async getReviewScoped(workflowId: string, reviewId: string): Promise<WorkflowReviewEntity> {
    if (!isIdShape(reviewId)) throw new DomainError(`Review ${reviewId} not found`, 404);
    const review = await this.dataSource.manager.findOne(WorkflowReviewEntity, { where: { id: reviewId } });
    if (!review || review.workflowId !== workflowId) {
      throw new DomainError(`Review ${reviewId} not found`, 404);
    }
    return review;
  }

  async getReviewDetail(workflowId: string, reviewId: string): Promise<Record<string, unknown>> {
    const review = await this.getReviewScoped(workflowId, reviewId);
    const em = this.dataSource.manager;
    const decisions = await this.decisionsOn(em, review);
    const summary = await this.toSummary(review, decisions);

    const comments = await em.find(ReviewCommentEntity, {
      where: { reviewId: review.id },
      order: { createdAt: 'ASC' },
    });
    const approvals = await em.find(ReviewApprovalEntity, {
      where: { reviewId: review.id },
      order: { createdAt: 'ASC' },
    });
    const userIds = [...new Set([...comments.map((c) => c.authorId), ...approvals.map((a) => a.reviewerId)])];
    const users = userIds.length ? await em.find(UserEntity, { where: { id: In(userIds) } }) : [];
    const nameOf = new Map(users.map((u) => [u.id, u.name]));
    const [source, target] = await Promise.all([
      em.findOne(WorkflowBranchEntity, { where: { id: review.sourceBranchId } }),
      em.findOne(WorkflowBranchEntity, { where: { id: review.targetBranchId } }),
    ]);

    return {
      ...summary,
      source_head_version_id: source?.headVersionId ?? null,
      target_head_version_id: target?.headVersionId ?? null,
      up_to_date: source && target ? await this.targetHasSource(em, source, target) : false,
      target_protected: target?.isProtected ?? false,
      ...(await this.approvalOf(em, review, decisions, source, target)),
      changes_requested_by: decisions
        .filter((d) => d.decision === 'rejected')
        .map((d) => ({ reviewer_name: d.reviewerName, is_author: d.byAuthor })),
      merge_blocked_by_test: await this.mergeBlockedByTest(em, review),
      description: review.description,
      last_test: review.lastTest ?? null,
      last_test_current: await this.lastTestCurrent(em, review, source, target),
      comments: comments.map((c) => ({
        id: c.id,
        author_name: nameOf.get(c.authorId) ?? null,
        body: c.body,
        node_id: c.nodeId,
        created_at: c.createdAt?.toISOString() ?? null,
      })),
      approvals: approvals.map((a) => ({
        id: a.id,
        reviewer_name: nameOf.get(a.reviewerId) ?? null,
        decision: a.decision,
        comment: a.comment,
        created_at: a.createdAt?.toISOString() ?? null,
      })),
    };
  }

  async addComment(
    workflowId: string,
    reviewId: string,
    authorId: string,
    body: string,
    nodeId: string | null,
  ): Promise<ReviewCommentEntity> {
    return this.dataSource.transaction(async (em) => {
      await lockWorkflowForWrite(em, workflowId);
      const review = await this.lockReview(em, workflowId, reviewId, false);
      if (review.status === 'merged' || review.status === 'closed') {
        throw new DomainError('Cannot comment on a closed or merged review');
      }
      const comment = em.create(ReviewCommentEntity, {
        id: newId(),
        reviewId: review.id,
        authorId,
        body,
        nodeId,
        createdAt: now(),
      });
      await em.save(ReviewCommentEntity, comment);
      return comment;
    });
  }

  async submitApproval(
    workflowId: string,
    reviewId: string,
    reviewerId: string,
    decision: ApprovalDecision,
    comment: string | null,
    shownSourceVersionId: string | null = null,
  ): Promise<{ approval: ReviewApprovalEntity; reviewStatus: ReviewStatus }> {
    return this.dataSource.transaction(async (em) => {
      await lockWorkflowForWrite(em, workflowId);
      // Lock the review row so concurrent decisions can't race the derived status.
      const review = await this.reviewRow(em, workflowId, reviewId, 'pessimistic_write');
      if (review.status === 'merged' || review.status === 'closed') {
        throw new DomainError('Cannot approve a closed or merged review');
      }
      if (decision === 'approved' && review.authorId === reviewerId) {
        // Only where someone else could actually approve — a solo workspace must not deadlock.
        const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
        const others = wf?.orgId
          ? await em.count(OrgMemberEntity, { where: { orgId: wf.orgId, userId: Not(reviewerId) } })
          : 0;
        if (others > 0) {
          throw new DomainError('Your own review needs someone else to approve it', 409, {
            code: 'self_approval_blocked',
          });
        }
      }

      // Unlocked: the approval records the head it was checked against, so a later commit leaves it stale, never wrong.
      const sourceBranch = await em.findOne(WorkflowBranchEntity, { where: { id: review.sourceBranchId } });
      if (shownSourceVersionId && sourceBranch?.headVersionId !== shownSourceVersionId) {
        throw new DomainError(
          `'${sourceBranch?.name ?? 'The branch'}' has changed since you loaded this review — look over the new changes, then decide again`,
          409,
          { code: 'review_moved' },
        );
      }
      const approval = em.create(ReviewApprovalEntity, {
        id: newId(),
        reviewId: review.id,
        reviewerId,
        decision,
        comment,
        createdAt: now(),
        sourceVersionId: sourceBranch?.headVersionId ?? null,
      });
      await em.save(ReviewApprovalEntity, approval);

      review.status = reviewStatusOf(review, await this.decisionsOn(em, review));
      review.updatedAt = now();
      await em.save(WorkflowReviewEntity, review);

      const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
      await this.events.emit(em, {
        orgId: wf?.orgId ?? null,
        actorUserId: reviewerId,
        type: `review.${decision}`,
        subjectType: 'review',
        subjectId: review.id,
        payload: eventPayloadOf(wf),
      });
      return { approval, reviewStatus: review.status };
    });
  }

  async mergeReview(
    workflowId: string,
    reviewId: string,
    userId: string,
    resolutions?: MergeResolution[],
  ): Promise<Record<string, unknown>> {
    const seen = isIdShape(reviewId)
      ? await this.dataSource.manager.findOne(WorkflowReviewEntity, { where: { id: reviewId, workflowId } })
      : null;
    const pair: MergePair | null = seen ? { ids: [seen.sourceBranchId, seen.targetBranchId] } : null;
    // ONE transaction: the NOWAIT review lock must be held ACROSS the merge.
    return this.branches.withMergeFacts(workflowId, pair, resolutions, (facts) =>
      this.dataSource
        .transaction(async (em) => {
          await lockWorkflowForWrite(em, workflowId);
          const review = await this.lockReview(em, workflowId, reviewId, true);
          if (review.status === 'merged') throw new DomainError('Review is already merged');
          if (review.status === 'closed') throw new DomainError('Review is closed');

          const target = await em.findOne(WorkflowBranchEntity, { where: { id: review.targetBranchId } });
          const source = await em.findOne(WorkflowBranchEntity, { where: { id: review.sourceBranchId } });
          if (!target || !source) throw new DomainError('Review branches no longer exist');

          if (
            target.isProtected &&
            reviewStatusOf(review, await this.decisionsOn(em, review)) !== 'approved'
          ) {
            throw new DomainError('Target branch is protected — review must be approved before merging');
          }

          const result = await this.branches.mergeBranchIn(
            em,
            workflowId,
            source.name,
            target.name,
            userId,
            facts,
            resolutions,
          );
          if (!result.success) {
            return {
              status: 'conflicts',
              conflicts: result.conflicts.map((c) => ({
                node_id: c.node_id,
                node_name: c.node_name,
                kind: c.kind,
                field_path: c.field_path,
                deleted_on: c.deleted_on ?? null,
                source_value: c.source_value,
                target_value: c.target_value,
                ancestor_value: c.ancestor_value,
              })),
            };
          }

          review.status = 'merged';
          review.mergedVersionId = result.mergedVersionId;
          review.updatedAt = now();
          await em.save(WorkflowReviewEntity, review);
          const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
          await this.events.emit(em, {
            orgId: wf?.orgId ?? null,
            actorUserId: userId,
            type: 'review.merged',
            subjectType: 'review',
            subjectId: review.id,
            payload: eventPayloadOf(wf, { merged_version_id: result.mergedVersionId }),
          });
          return { status: 'merged', merged_version_id: result.mergedVersionId, warnings: result.warnings };
        })
        .catch((err: unknown) => {
          const code =
            (err as { driverError?: { code?: string }; code?: string }).driverError?.code ??
            (err as { code?: string }).code;
          if (code === PG_LOCK_NOT_AVAILABLE) {
            throw new DomainError('This review is being changed by someone else — retry shortly', 409, {
              code: 'review_busy',
            });
          }
          throw err;
        }),
    );
  }

  /** Lock a review's branches and then the review, the order a branch delete takes them; `exclusive` takes the review FOR UPDATE NOWAIT. 404 once it is gone. */
  private async lockReview(
    em: EntityManager,
    workflowId: string,
    reviewId: string,
    exclusive: boolean,
  ): Promise<WorkflowReviewEntity> {
    const seen = await this.reviewRow(em, workflowId, reviewId, null);
    await this.branches.lockBranches(em, workflowId, { ids: [seen.sourceBranchId, seen.targetBranchId] });
    return this.reviewRow(em, workflowId, reviewId, exclusive ? 'nowait' : 'for_key_share');
  }

  /** The workflow's review by id, read under `lock` ('nowait' = FOR UPDATE NOWAIT); 404 when there is none. */
  private async reviewRow(
    em: EntityManager,
    workflowId: string,
    reviewId: string,
    lock: 'pessimistic_write' | 'nowait' | 'for_key_share' | null,
  ): Promise<WorkflowReviewEntity> {
    const notFound = new DomainError(`Review ${reviewId} not found`, 404);
    if (!isIdShape(reviewId)) throw notFound;
    const query = em
      .createQueryBuilder(WorkflowReviewEntity, 'r')
      .where('r.id = :reviewId AND r.workflow_id = :workflowId', { reviewId, workflowId });
    if (lock === 'nowait') query.setLock('pessimistic_write').setOnLocked('nowait');
    else if (lock) query.setLock(lock);
    const review = await query.getOne();
    if (!review) throw notFound;
    return review;
  }

  async closeReview(workflowId: string, reviewId: string, actorId: string): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      await lockWorkflowForWrite(em, workflowId);
      const review = await this.reviewRow(em, workflowId, reviewId, 'pessimistic_write');
      if (review.status === 'merged') throw new DomainError('Cannot close a merged review');
      await em.update(WorkflowReviewEntity, { id: review.id }, { status: 'closed', updatedAt: now() });
      const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
      await this.events.emit(em, {
        orgId: wf?.orgId ?? null,
        actorUserId: actorId,
        type: 'review.closed',
        subjectType: 'review',
        subjectId: review.id,
        payload: eventPayloadOf(wf),
      });
    });
  }

  private async decisionsOn(em: EntityManager, review: WorkflowReviewEntity): Promise<StandingDecision[]> {
    return (await standingDecisions(em, [review.id])).get(review.id) ?? [];
  }

  /** Whether the review's last test ran on what the branches hold now; null when it was never tested. */
  private async lastTestCurrent(
    em: EntityManager,
    review: WorkflowReviewEntity,
    source: WorkflowBranchEntity | null,
    target: WorkflowBranchEntity | null,
  ): Promise<boolean | null> {
    const tested = review.lastTest;
    if (!tested) return null;
    if (
      !tested.source_version_id ||
      !tested.target_version_id ||
      !source?.headVersionId ||
      !target?.headVersionId
    )
      return false;
    return this.branches.testCoversHeads(
      em,
      { source: tested.source_version_id, target: tested.target_version_id },
      { source: source.headVersionId, target: target.headVersionId },
    );
  }

  /** Whether the approval covers the source's current head and, when it doesn't, why — the protected merge gate's answer. */
  private async approvalOf(
    em: EntityManager,
    review: WorkflowReviewEntity,
    decisions: StandingDecision[],
    source: WorkflowBranchEntity | null,
    target: WorkflowBranchEntity | null,
  ): Promise<{
    approval_current: boolean;
    approval_stale_reason: Exclude<ApprovalStanding, 'current'> | null;
  }> {
    if (reviewStatusOf(review, decisions) !== 'approved' || !source || !target)
      return { approval_current: false, approval_stale_reason: null };
    const standing = await this.branches.approvalStanding(em, review.workflowId, source, target);
    return standing === 'current'
      ? { approval_current: true, approval_stale_reason: null }
      : { approval_current: false, approval_stale_reason: standing };
  }

  /** The conclusive failing test that refuses this merge right now, as the merge gate itself would answer. */
  private async mergeBlockedByTest(
    em: EntityManager,
    review: WorkflowReviewEntity,
  ): Promise<MergeBlockedByTest | null> {
    if (review.status === 'merged' || review.status === 'closed') return null;
    const blocking = await this.branches.testBlockingMerge(
      em,
      review.workflowId,
      review.sourceBranchId,
      review.targetBranchId,
    );
    if (!blocking) return null;
    return {
      review_id: blocking.review?.id ?? null,
      title: blocking.review?.title ?? null,
      source_branch: blocking.review?.sourceBranch ?? null,
      target_branch: blocking.review?.targetBranch ?? null,
      error: blocking.error,
      tested_at: blocking.testedAt,
    };
  }

  private async targetHasSource(
    em: EntityManager,
    source: WorkflowBranchEntity,
    target: WorkflowBranchEntity,
  ): Promise<boolean> {
    if (!source.headVersionId) return true;
    if (!target.headVersionId) return false;
    return this.branches.historyContains(em, target.headVersionId, source.headVersionId);
  }

  private async toSummary(
    review: WorkflowReviewEntity,
    decisions: StandingDecision[],
  ): Promise<Record<string, unknown>> {
    const em = this.dataSource.manager;
    const source = await em.findOne(WorkflowBranchEntity, { where: { id: review.sourceBranchId } });
    const target = await em.findOne(WorkflowBranchEntity, { where: { id: review.targetBranchId } });
    const author = await em.findOne(UserEntity, { where: { id: review.authorId } });
    const commentCount = await em.count(ReviewCommentEntity, { where: { reviewId: review.id } });

    return {
      id: review.id,
      title: review.title,
      status: reviewStatusOf(review, decisions),
      source_branch: source?.name ?? '',
      target_branch: target?.name ?? '',
      author_name: author?.name ?? null,
      created_at: review.createdAt?.toISOString() ?? null,
      updated_at: review.updatedAt?.toISOString() ?? null,
      comment_count: commentCount,
      approval_count: decisions.filter((d) => d.decision === 'approved').length,
    };
  }
}

/** Why a protected merge is refused right now; the review fields are null once that review's branch is gone. */
interface MergeBlockedByTest {
  review_id: string | null;
  title: string | null;
  source_branch: string | null;
  target_branch: string | null;
  error: string | null;
  tested_at: string;
}

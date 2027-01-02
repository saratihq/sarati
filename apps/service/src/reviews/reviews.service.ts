import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { In, type DataSource, type EntityManager } from 'typeorm';

import { madeByOf, madeByView } from '../auth/made-by';
import { isTeamKey, type Principal } from '../auth/principal';
import { DomainError } from '../common/domain-error';
import { isIdShape, newId, now } from '../database/ids';
import {
  ReviewApprovalEntity,
  ReviewCommentEntity,
  WorkflowReviewEntity,
  type ApprovalDecision,
  type ReviewStatus,
} from '../database/entities/review.entity';
import { UserEntity } from '../database/entities/user.entity';
import { WorkflowBranchEntity } from '../database/entities/workflow-branch.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { EventsService } from '../events/events.service';
import { stepsSharingAName } from '../ir/diff';
import { nodeById, type WorkflowIR } from '../ir/models';
import {
  assertHeadShown,
  BranchService,
  type MergeDecision,
  type MergePair,
  type NamedVersion,
} from '../workflows/branch.service';
import { eventPayloadOf } from '../workflows/example-workflow';
import { conflictsBody } from '../workflows/merge-conflicts-body';
import { VersionsReadService } from '../workflows/versions-read.service';
import { makersBrought } from '../workflows/version-history';
import { lockWorkflowForWrite } from '../workflows/workflow-row-lock';
import type { ReviewTestSummary } from './review-test.types';
import {
  changesAskedFor,
  decidedOnReview,
  isEnded,
  lapseOf,
  liveReviewsOf,
  reviewStatusOf,
  standingDecisions,
  type LiveReview,
  type StaleApproval,
  type StandingDecision,
} from './standing-decisions';
import { blockToldToTeam, type MergeBlockedByTest, type NamedReviewTest, testToldToTeam } from './told-test';
import { mayApprove, type ApprovalAnswer } from './who-may-approve';

const PG_LOCK_NOT_AVAILABLE = '55P03';

/** Machine code a caller can branch on, rather than matching prose. */
export const REVIEW_ALREADY_OPEN = 'review_already_open';

/** Machine code for a review of a branch whose every change the target already has. */
export const NOTHING_TO_REVIEW = 'nothing_to_review';

/** Why a second review of the same branches is refused, and the way on. */
function underWayMessage(
  review: LiveReview,
  source: string,
  target: string,
  stale: StaleApproval | null,
): string {
  const named = `The review of '${source}' into '${target}'`;
  return `${named} ${wayOn(review, source, stale)}, or close it to start over.`;
}

function wayOn({ status, decisions }: LiveReview, source: string, stale: StaleApproval | null): string {
  if (status === 'rejected') return `is still under way: ${changesAskedFor(decisions, source)}`;
  if (status !== 'approved') return 'is already open. Use that one';
  if (stale === null) return 'is already approved. Merge that one';
  const before =
    stale === 'moved'
      ? `for an earlier version of '${source}'`
      : 'before an approval covered one exact version';
  return `was approved ${before}. Get it approved again and merge that one`;
}

/**
 * Reviews: one review under way per (source, target) pair, status derived from the decisions that stand
 * (constitution #15), merge under a FOR UPDATE NOWAIT lock, and every review id scoped to its workflow.
 */
@Injectable()
export class ReviewsService {
  private readonly logger = new Logger(ReviewsService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly branches: BranchService,
    private readonly events: EventsService,
    private readonly versionsRead: VersionsReadService,
  ) {}

  async createReview(
    workflowId: string,
    sourceBranchName: string,
    targetBranchName: string,
    title: string,
    author: Principal,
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
        author,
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
    author: Principal,
    description: string | null,
  ): Promise<WorkflowReviewEntity> {
    const { source, target } = await this.branches.lockBranchPair(
      em,
      workflowId,
      sourceBranchName,
      targetBranchName,
    );

    const live = await liveReviewsOf(em, workflowId, source.id, target.id);
    const underWay = live.find((r) => r.status === 'rejected') ?? live[0];
    if (underWay) {
      const standing = target.isProtected
        ? await this.branches.approvalStanding(em, workflowId, source, target)
        : null;
      const stale = standing === 'current' ? null : standing;
      throw new DomainError(underWayMessage(underWay, sourceBranchName, targetBranchName, stale), 409, {
        code: REVIEW_ALREADY_OPEN,
        review_id: underWay.id,
      });
    }

    if (await this.branches.hasAllOf(em, target, source)) {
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
      authorId: author.user.id,
      ...madeByOf(author),
      createdAt: now(),
      updatedAt: now(),
    });
    await em.save(WorkflowReviewEntity, review);

    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    await this.events.emit(em, {
      orgId: wf?.orgId ?? null,
      by: author,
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

  /** One review in full, as `viewer` sees it: a key or agent of a team workspace is told a test's verdict, not its data. */
  async getReviewDetail(
    workflowId: string,
    reviewId: string,
    viewer: Principal,
  ): Promise<Record<string, unknown>> {
    const review = await this.getReviewScoped(workflowId, reviewId);
    const em = this.dataSource.manager;
    const decided = await decidedOnReview(em, review.id);
    const decisions = decided.standing;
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

    const mustCover = target?.isProtected && !isEnded(review) ? source : null;
    const teamKey = isTeamKey(viewer);
    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    const approvalRefused = isEnded(review)
      ? null
      : await this.approvalRefusedNow(
          em,
          wf?.orgId ?? null,
          viewer.user.id,
          review,
          source?.headVersionId ?? null,
        );
    const blocked = await this.mergeBlockedByTest(em, review);
    const lastTest = review.lastTest ? await this.namingVersions(workflowId, review.lastTest) : null;

    return {
      ...summary,
      source_head_version_id: source?.headVersionId ?? null,
      target_head_version_id: target?.headVersionId ?? null,
      merged_version_id: review.mergedVersionId,
      up_to_date: source && target ? await this.branches.hasAllOf(em, target, source) : false,
      changes_requested_by: decisions
        .filter((d) => d.decision === 'rejected')
        .map((d) => ({
          reviewer_name: d.reviewerName,
          is_author: d.byAuthor,
          cleared_by_others: d.clearedByOthers,
          is_you: d.reviewerId === viewer.user.id,
        })),
      approval_refused: approvalRefused,
      merge_blocked_by_test: blocked && teamKey ? blockToldToTeam(blocked) : blocked,
      description: review.description,
      last_test: lastTest && teamKey ? testToldToTeam(lastTest) : lastTest,
      last_test_current: await this.lastTestCurrent(em, review, source, target),
      comments: comments.map((c) => ({
        id: c.id,
        author_name: nameOf.get(c.authorId) ?? null,
        made_by: madeByView(c),
        body: c.body,
        node_id: c.nodeId,
        created_at: c.createdAt?.toISOString() ?? null,
      })),
      approvals: approvals.map((a, at) => ({
        id: a.id,
        lapsed: lapseOf(approvals, at, decided, mustCover),
        reviewer_name: nameOf.get(a.reviewerId) ?? null,
        decision: a.decision,
        nobody_else_could: a.nobodyElseCould,
        comment: a.comment,
        created_at: a.createdAt?.toISOString() ?? null,
      })),
    };
  }

  async addComment(
    workflowId: string,
    reviewId: string,
    author: Principal,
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
        authorId: author.user.id,
        ...madeByOf(author),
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
    reviewer: Principal,
    decision: ApprovalDecision,
    comment: string | null,
    shownSourceVersionId: string | null = null,
  ): Promise<{ approval: ReviewApprovalEntity; reviewStatus: ReviewStatus }> {
    const reviewerId = reviewer.user.id;
    return this.dataSource.transaction(async (em) => {
      await lockWorkflowForWrite(em, workflowId);
      // Lock the review row so concurrent decisions can't race the derived status.
      const review = await this.reviewRow(em, workflowId, reviewId, 'pessimistic_write');
      if (review.status === 'merged' || review.status === 'closed') {
        throw new DomainError('Cannot approve a closed or merged review');
      }
      // Unlocked: the approval records the head it was checked against, so a later commit leaves it stale, never wrong.
      const sourceBranch = await em.findOne(WorkflowBranchEntity, { where: { id: review.sourceBranchId } });
      if (sourceBranch) {
        assertHeadShown(sourceBranch, shownSourceVersionId, { loaded: 'this review', act: 'decide' });
      }
      const sourceVersionId = sourceBranch?.headVersionId ?? null;
      const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
      const { refusal, nobodyElseCould } =
        decision === 'approved'
          ? await this.mayApproveNow(em, wf?.orgId ?? null, reviewerId, review, sourceVersionId)
          : { refusal: null, nobodyElseCould: false };
      if (refusal) throw refusal;
      const approval = em.create(ReviewApprovalEntity, {
        id: newId(),
        reviewId: review.id,
        reviewerId,
        decision,
        comment,
        createdAt: now(),
        sourceVersionId,
        nobodyElseCould,
      });
      await em.save(ReviewApprovalEntity, approval);

      review.status = reviewStatusOf(review, await this.decisionsOn(em, review));
      review.updatedAt = now();
      await em.save(WorkflowReviewEntity, review);

      await this.events.emit(em, {
        orgId: wf?.orgId ?? null,
        by: reviewer,
        type: `review.${decision}`,
        subjectType: 'review',
        subjectId: review.id,
        payload: eventPayloadOf(wf),
      });
      return { approval, reviewStatus: review.status };
    });
  }

  /** Why {@link mayApproveNow} would refuse, for the card to say beforehand. Fail-open: where that can't be told the card still loads, and approving decides. */
  private async approvalRefusedNow(
    em: EntityManager,
    orgId: string | null,
    viewerId: string,
    review: WorkflowReviewEntity,
    sourceVersionId: string | null,
  ): Promise<string | null> {
    try {
      const { refusal } = await this.mayApproveNow(em, orgId, viewerId, review, sourceVersionId);
      return refusal?.message ?? null;
    } catch (err) {
      this.logger.warn(`Review ${review.id}: can't tell beforehand who may approve it: ${String(err)}`);
      return null;
    }
  }

  /** {@link mayApprove} of what `review` brings while its source is at `sourceVersionId`; a target that moves on can only take from it. */
  private async mayApproveNow(
    em: EntityManager,
    orgId: string | null,
    reviewerId: string,
    review: WorkflowReviewEntity,
    sourceVersionId: string | null,
  ): Promise<ApprovalAnswer> {
    const target = await em.findOne(WorkflowBranchEntity, { where: { id: review.targetBranchId } });
    const targetVersionId = target?.headVersionId ?? null;
    const proposed = {
      authorId: review.authorId,
      makers: await makersBrought(em, sourceVersionId, targetVersionId),
    };
    return mayApprove(em, orgId, reviewerId, proposed, () =>
      this.branches.lastChangeBrought(em, sourceVersionId, targetVersionId),
    );
  }

  async mergeReview(
    workflowId: string,
    reviewId: string,
    actor: Principal,
    decision: MergeDecision = {},
  ): Promise<Record<string, unknown>> {
    const seen = isIdShape(reviewId)
      ? await this.dataSource.manager.findOne(WorkflowReviewEntity, { where: { id: reviewId, workflowId } })
      : null;
    const pair: MergePair | null = seen ? { ids: [seen.sourceBranchId, seen.targetBranchId] } : null;
    // ONE transaction: the NOWAIT review lock must be held ACROSS the merge.
    return this.branches.withMergeFacts(workflowId, pair, decision.resolutions, (facts) =>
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
            actor,
            facts,
            decision,
          );
          if (!result.success) return conflictsBody(result);

          await this.branches.endReviewsMerged(em, workflowId, result, actor, review.id);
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

  async closeReview(workflowId: string, reviewId: string, actor: Principal): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      await lockWorkflowForWrite(em, workflowId);
      const review = await this.reviewRow(em, workflowId, reviewId, 'pessimistic_write');
      if (review.status === 'merged') throw new DomainError('Cannot close a merged review');
      await em.update(WorkflowReviewEntity, { id: review.id }, { status: 'closed', updatedAt: now() });
      const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
      await this.events.emit(em, {
        orgId: wf?.orgId ?? null,
        by: actor,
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

  /** A test with the versions it ran named, for whoever reads its verdict. */
  async namingVersions(workflowId: string, test: ReviewTestSummary): Promise<NamedReviewTest> {
    const name = (versionId: string | null): Promise<NamedVersion | null> =>
      versionId ? this.branches.namedVersion(workflowId, versionId) : Promise.resolve(null);
    const [source_version, target_version, steps] = await Promise.all([
      name(test.source_version_id),
      name(test.target_version_id),
      this.stepsNamed(workflowId, test),
    ]);
    return { ...test, source_version, target_version, steps };
  }

  private async stepsNamed(
    workflowId: string,
    { regression, changed_steps = [], source_version_id, target_version_id }: ReviewTestSummary,
  ): Promise<NamedReviewTest['steps']> {
    const { changed, added, removed } = regression;
    const ids = [...new Set([...changed.map((c) => c.node_id), ...changed_steps, ...added, ...removed])];
    if (ids.length === 0) return {};
    const irOf = async (versionId: string | null): Promise<WorkflowIR> => {
      const version = versionId ? await this.versionsRead.findVersionById(workflowId, versionId) : null;
      return (version?.workflowJson ?? { nodes: [], edges: [] }) as unknown as WorkflowIR;
    };
    const [source, target] = await Promise.all([irOf(source_version_id), irOf(target_version_id)]);
    const shared = stepsSharingAName(target, source);
    return Object.fromEntries(
      ids.flatMap((id) => {
        const step = (nodeById(source, id) ?? nodeById(target, id))?.name;
        return step ? [[id, { name: step, name_shared: shared.has(id) }]] : [];
      }),
    );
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
    approval_stale_reason: StaleApproval | null;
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
      made_by: madeByView(review),
      created_at: review.createdAt?.toISOString() ?? null,
      updated_at: review.updatedAt?.toISOString() ?? null,
      target_protected: target?.isProtected ?? false,
      ...(await this.approvalOf(em, review, decisions, source, target)),
      comment_count: commentCount,
      approval_count: decisions.filter((d) => d.decision === 'approved').length,
    };
  }
}

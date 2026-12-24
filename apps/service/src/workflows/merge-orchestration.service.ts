import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import type { Principal } from '../auth/principal';
import { DomainError } from '../common/domain-error';
import { BranchService, type MergeDecision, type MergePair } from './branch.service';
import { conflictsBody } from './merge-conflicts-body';
import { lockWorkflowForWrite } from './workflow-row-lock';

/** Machine code for a merge whose target already has every change on the source. */
export const NOTHING_TO_MERGE = 'nothing_to_merge';

/** The branches-page merge entry point: merge, then delete the source branch + its tags. The reviews-page entry deliberately does NOT clean up. */
@Injectable()
export class MergeOrchestrationService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly branches: BranchService,
  ) {}

  async mergeAndCleanup(
    workflowId: string,
    sourceBranchName: string,
    targetBranchName: string,
    actor: Principal,
    decision: MergeDecision = {},
  ): Promise<Record<string, unknown>> {
    const merging: MergePair = { names: [sourceBranchName, targetBranchName] };
    // One transaction, so the source stays locked from the merge until its cleanup commits.
    return this.branches.withMergeFacts(workflowId, merging, decision.resolutions, (facts) =>
      this.dataSource.transaction(async (em) => {
        await lockWorkflowForWrite(em, workflowId);
        const pair = await this.branches.lockBranchPair(em, workflowId, sourceBranchName, targetBranchName);
        const result = await this.branches.mergeBranchIn(
          em,
          workflowId,
          sourceBranchName,
          targetBranchName,
          actor,
          facts,
          decision,
        );

        if (!result.success) return conflictsBody(result);

        // Refused before the cleanup below, which would otherwise delete a branch that merged nothing.
        if (result.mergedVersionId === null) {
          throw new DomainError(
            `'${sourceBranchName}' has no changes that '${targetBranchName}' doesn't already have — there is nothing to merge.`,
            409,
            { code: NOTHING_TO_MERGE },
          );
        }
        const merged = {
          status: 'merged',
          merged_version_id: result.mergedVersionId,
          warnings: result.warnings,
        };

        // A resolved review keeps its source: `workflow_reviews.source_branch_id` is ON DELETE CASCADE.
        const resolvedReviewIds = await this.branches.endReviewsMerged(em, workflowId, result, actor);
        if (resolvedReviewIds.length > 0) {
          return {
            ...merged,
            cleaned_up: null,
            reviews_resolved: resolvedReviewIds.map((id) => ({ review_id: id, status: 'merged' })),
          };
        }

        // A protected branch outlives its merge, as the default branch does: neither can be deleted.
        if (pair.source.isProtected || pair.source.isDefault) return { ...merged, cleaned_up: null };
        await this.branches.deleteBranchIn(em, workflowId, sourceBranchName, actor);

        return { ...merged, cleaned_up: { branch_deleted: sourceBranchName } };
      }),
    );
  }

  /**
   * Bring `fromBranch`'s changes into `branchName` — how a branch takes its target's newer work before merging
   * back, so conflicts are resolved on the branch, where a review and a test see the result. Never deletes a branch.
   */
  async updateFrom(
    workflowId: string,
    branchName: string,
    fromBranch: string,
    actor: Principal,
    decision: MergeDecision = {},
  ): Promise<Record<string, unknown>> {
    const merging: MergePair = { names: [fromBranch, branchName] };
    return this.branches.withMergeFacts(workflowId, merging, decision.resolutions, (facts) =>
      this.dataSource.transaction(async (em) => {
        await lockWorkflowForWrite(em, workflowId);
        const target = (
          await this.branches.lockBranches(em, workflowId, { names: [fromBranch, branchName] })
        ).find((b) => b.name === branchName);
        if (target?.isProtected) {
          throw new DomainError(
            `Branch '${branchName}' is protected — it takes changes only through a review`,
            409,
            { code: 'branch_protected' },
          );
        }
        const result = await this.branches.mergeBranchIn(
          em,
          workflowId,
          fromBranch,
          branchName,
          actor,
          facts,
          { ...decision, act: 'update' },
        );
        if (!result.success) return conflictsBody(result);
        return result.mergedVersionId === null
          ? { status: 'up_to_date', merged_version_id: null }
          : { status: 'merged', merged_version_id: result.mergedVersionId, warnings: result.warnings };
      }),
    );
  }
}

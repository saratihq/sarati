import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { madeByView } from '../auth/made-by';
import { requirePrincipal, requireScopeToo } from '../auth/principal';
import type { ApprovalDecision } from '../database/entities/review.entity';
import type { PolicyAction } from '../policy/policy.service';
import { MergeDecisionDto, mergeDecisionOf } from '../workflows/merge-decision.dto';
import { WorkflowsReadService } from '../workflows/workflows-read.service';
import { ReviewTestService } from './review-test.service';
import { ReviewsService } from './reviews.service';
import { OpenToTeamKeys, Scope } from '../auth/scope.decorator';
import { WorkflowAccessService } from '../workflows/workflow-access.service';

class CreateReviewDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  source_branch!: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  target_branch = 'main';

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  title!: string;

  @IsOptional()
  @IsString()
  description?: string;
}

class CommentDto {
  @IsString()
  @MinLength(1)
  body!: string;

  @IsOptional()
  @IsString()
  node_id?: string;
}

class ApprovalDto {
  @IsIn(['approved', 'rejected', 'commented'])
  decision!: ApprovalDecision;

  @IsOptional()
  @IsString()
  comment?: string;

  /** The source version the reviewer was shown; if the branch has moved since, the decision is refused. */
  @IsOptional()
  @IsString()
  source_version_id?: string;
}

class TestBranchDto {
  /** Named environment to run under; omit for Default (personal connections). */
  @IsOptional()
  @IsString()
  environment_id?: string;

  /** Explicit trigger payload; omit to use the workflow's latest run's trigger. */
  @IsOptional()
  trigger_payload?: unknown;

  /** The head of the branch under review, as the caller was shown it; if it has moved since, nothing runs. */
  @IsOptional()
  @IsUUID()
  source_version_id?: string;

  /** The same for the branch it is held against. */
  @IsOptional()
  @IsUUID()
  target_version_id?: string;
}

/** Review endpoints; every review id is scoped to the path's workflow. */
@Controller('api/workflows/:workflowId/reviews')
@UseGuards(AuthGuard)
export class ReviewsController {
  constructor(
    private readonly reviews: ReviewsService,
    private readonly reviewTest: ReviewTestService,
    private readonly reads: WorkflowsReadService,
    private readonly access: WorkflowAccessService,
  ) {}

  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get()
  async list(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Query('status') status?: string,
  ): Promise<Record<string, unknown>> {
    await this.authorize(req, workflowId, 'read');
    return { workflow_id: workflowId, reviews: await this.reviews.listReviews(workflowId, status ?? null) };
  }

  @Scope('workflow:write')
  @OpenToTeamKeys()
  @Post()
  async create(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: CreateReviewDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'propose');
    const review = await this.reviews.createReview(
      workflowId,
      body.source_branch,
      body.target_branch,
      body.title,
      principal,
      body.description ?? null,
    );
    return {
      id: review.id,
      title: review.title,
      status: review.status,
      source_branch: body.source_branch,
      target_branch: body.target_branch,
      author_name: principal.user.name,
      made_by: madeByView(review),
      created_at: review.createdAt?.toISOString() ?? null,
    };
  }

  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get(':reviewId')
  async detail(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('reviewId') reviewId: string,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'read');
    return this.reviews.getReviewDetail(workflowId, reviewId, principal);
  }

  @Scope('workflow:write')
  @OpenToTeamKeys()
  @Post(':reviewId/comments')
  async comment(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('reviewId') reviewId: string,
    @Body() body: CommentDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'propose');
    const comment = await this.reviews.addComment(
      workflowId,
      reviewId,
      principal,
      body.body,
      body.node_id ?? null,
    );
    return {
      id: comment.id,
      author_name: principal.user.name,
      made_by: madeByView(comment),
      body: comment.body,
      node_id: comment.nodeId,
      created_at: comment.createdAt?.toISOString() ?? null,
    };
  }

  @Scope('workflow:deploy')
  @Post(':reviewId/approve')
  async approve(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('reviewId') reviewId: string,
    @Body() body: ApprovalDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'write');
    const { approval, reviewStatus } = await this.reviews.submitApproval(
      workflowId,
      reviewId,
      principal,
      body.decision,
      body.comment ?? null,
      body.source_version_id ?? null,
    );
    return {
      id: approval.id,
      reviewer_name: principal.user.name,
      decision: approval.decision,
      nobody_else_could: approval.nobodyElseCould,
      comment: approval.comment,
      created_at: approval.createdAt?.toISOString() ?? null,
      review_status: reviewStatus,
    };
  }

  @Scope('workflow:deploy')
  @Post(':reviewId/merge')
  async merge(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('reviewId') reviewId: string,
    @Body() body: MergeDecisionDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'merge');
    const result = await this.reviews.mergeReview(
      workflowId,
      reviewId,
      principal,
      mergeDecisionOf(body, principal),
    );
    if (result.status === 'conflicts') return { ...result, merged_version_id: null, cleaned_up: null };
    return {
      status: 'merged',
      merged_version_id: result.merged_version_id ?? null,
      conflicts: [],
      cleaned_up: null,
      warnings: result.warnings,
    };
  }

  /** Pre-merge "Test this branch": dual-run both heads on one payload. REALLY executes — live effects can fire; under an environment it takes the right to promote there. */
  @Scope('run:execute')
  @Post(':reviewId/test')
  async test(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('reviewId') reviewId: string,
    @Body() body: TestBranchDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'write');
    const summary = await this.reviewTest.testBranch(workflowId, reviewId, {
      principal,
      environmentId: body.environment_id ?? null,
      triggerPayload: body.trigger_payload,
      shown: { source: body.source_version_id, target: body.target_version_id },
    });
    return { ...summary };
  }

  /** What "Test this branch" can tell before it runs: the steps of the version the caller was shown, or of the branch's head, that would have no account to run as; it reads your accounts, so a key needs `connection:read` too. */
  @Scope('workflow:read')
  @Get(':reviewId/test/readiness')
  async testReadiness(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('reviewId') reviewId: string,
    @Query('environment_id') environmentId?: string,
    @Query('source_version_id') sourceVersionId?: string,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    requireScopeToo(principal, 'connection:read');
    await this.authorize(req, workflowId, 'read');
    const readiness = await this.reviewTest.readiness(
      workflowId,
      reviewId,
      { principal, environmentId: environmentId || null },
      sourceVersionId || null,
    );
    return { ...readiness };
  }

  @Scope('workflow:write')
  @Post(':reviewId/close')
  async close(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('reviewId') reviewId: string,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'write');
    await this.reviews.closeReview(workflowId, reviewId, principal);
    return { status: 'closed' };
  }

  private async authorize(req: Request, workflowId: string, action: PolicyAction): Promise<void> {
    await this.access.require(requirePrincipal(req), workflowId, action);
  }
}

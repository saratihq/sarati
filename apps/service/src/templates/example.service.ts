import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import type { Principal, UserPrincipal } from '../auth/principal';
import { DomainError } from '../common/domain-error';
import type { AuthoringFacts } from '../compose/author-validation';
import { ComposeCatalogService } from '../compose/compose-catalog.service';
import { EXAMPLE_LOCK_SPACE } from '../database/advisory-lock-spaces';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { OrgsService } from '../orgs/orgs.service';
import { ReviewsService } from '../reviews/reviews.service';
import { BranchService } from '../workflows/branch.service';
import { EXAMPLE_SOURCE } from '../workflows/example-workflow';
import { VersionsWriteService } from '../workflows/versions-write.service';
import { WorkflowLifecycleService } from '../workflows/workflow-lifecycle.service';
import {
  EXAMPLE_BRANCH,
  EXAMPLE_CHANGE,
  EXAMPLE_CHANGED,
  EXAMPLE_LIVE,
  EXAMPLE_REVIEW_DESCRIPTION,
  exampleDocument,
} from './example-document';

/** The example a person saves to see a change before it ships: one in their personal workspace, live, with a review waiting. */
@Injectable()
export class ExampleService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly orgs: OrgsService,
    private readonly catalog: ComposeCatalogService,
    private readonly lifecycle: WorkflowLifecycleService,
    private readonly branches: BranchService,
    private readonly versions: VersionsWriteService,
    private readonly reviews: ReviewsService,
  ) {}

  /** The example as its unsaved canvas shows it, and the caller's own where they saved one; looking makes nothing. */
  async look(
    principal: Principal,
  ): Promise<{ workflow: Record<string, unknown>; workflow_id: string | null }> {
    const { manager } = this.dataSource;
    const personal =
      principal.kind === 'user' ? await this.orgs.personalOrgOf(manager, principal.user.id) : null;
    return {
      workflow: exampleDocument(EXAMPLE_LIVE),
      workflow_id: personal ? await this.exampleOf(manager, personal.id) : null,
    };
  }

  /** The id of the caller's own example as they left it, made whole on the first ask and again once it is deleted; from any workspace, always their personal one. */
  async open(principal: Principal): Promise<string> {
    if (principal.kind !== 'user') {
      throw new DomainError('Only a signed-in person can open the example', 403);
    }
    const { manager } = this.dataSource;
    const personal = await this.orgs.personalOrgOf(manager, principal.user.id);
    if (!personal) throw new DomainError('Organization not found', 404);
    const existing = await this.exampleOf(manager, personal.id);
    if (existing) return existing;

    const owner: UserPrincipal = { ...principal, activeOrgId: personal.id, activeOrgRole: 'owner' };
    const facts = await this.catalog.authoringFacts(exampleDocument(EXAMPLE_LIVE), {
      userId: principal.user.id,
      orgId: personal.id,
    });
    const { id, made } = await this.dataSource.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [EXAMPLE_LOCK_SPACE, personal.id]);
      const theirs = await this.exampleOf(em, personal.id);
      return theirs ? { id: theirs, made: false } : { id: await this.makeIn(em, owner, facts), made: true };
    });
    if (made) await this.lifecycle.startTriggersOf(id);
    return id;
  }

  private async exampleOf(em: EntityManager, orgId: string): Promise<string | null> {
    const wf = await em.findOne(WorkflowEntity, {
      select: { id: true },
      where: { orgId, source: EXAMPLE_SOURCE },
      order: { createdAt: 'ASC' },
    });
    return wf?.id ?? null;
  }

  private async makeIn(em: EntityManager, principal: UserPrincipal, facts: AuthoringFacts): Promise<string> {
    const live = await this.lifecycle.deployLiveIn(
      em,
      { principal, irDoc: exampleDocument(EXAMPLE_LIVE), source: EXAMPLE_SOURCE },
      facts,
    );
    if (!live) throw new DomainError('You may not change what runs in this workspace', 403);
    const workflowId = live.workflow.id;
    await this.branches.createBranchIn(em, workflowId, EXAMPLE_BRANCH, live.version.id, principal);
    await this.versions.commitIn(
      em,
      {
        workflowId,
        workflowIr: exampleDocument(EXAMPLE_CHANGED),
        branchName: EXAMPLE_BRANCH,
        commitMessage: EXAMPLE_CHANGE,
        principal,
        baseVersionId: live.version.id,
      },
      facts,
    );
    await this.reviews.createReviewIn(
      em,
      workflowId,
      EXAMPLE_BRANCH,
      live.branchName,
      EXAMPLE_CHANGE,
      principal,
      EXAMPLE_REVIEW_DESCRIPTION,
    );
    return workflowId;
  }
}

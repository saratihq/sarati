import { Injectable } from '@nestjs/common';
import { repairDocumentLayout } from '../compose/apply-ops';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import type { Principal } from '../auth/principal';
import { DomainError } from '../common/domain-error';
import { newId, now } from '../database/ids';
import { rawMutateReturning, rawQuery } from '../database/raw-query';
import { WorkflowBranchEntity } from '../database/entities/workflow-branch.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import { WorkflowVersionTagEntity } from '../database/entities/workflow-version-tag.entity';
import { EventsService } from '../events/events.service';
import {
  assertAuthoredIrValid,
  assertSavableSize,
  type AuthoringFacts,
  type ValidationError,
} from '../compose/author-validation';
import { ComposeCatalogService } from '../compose/compose-catalog.service';
import { EnvPointersService } from './env-pointers.service';
import { TriggerSignalsService } from '../triggers/trigger-signals.service';
import { lockDeletable } from '../triggers/trigger-release';
import { VersionsWriteService } from './versions-write.service';
import { lockOrgForWrite } from '../orgs/org-row-lock';
import {
  lockPointerEnvironments,
  lockRunEnvironments,
  lockWorkflowForPointerMove,
} from './workflow-row-lock';

/** What a caller must say to create a workflow; `irDoc` is the v1 document. */
export interface DraftCreateInput {
  /** The creator: identity, and the tenancy the workflow is attributed to (`activeOrgId`). */
  principal: Principal;
  name: string;
  description?: string | null;
  irDoc: Record<string, unknown>;
  commitMessage?: string | null;
}

/** How a `POST /api/deploy` create asks for its v1. */
export interface DeployCreateOptions {
  /** False: v1 is a draft, whoever creates it. */
  live: boolean;
}

/** A created draft: its workflow, the default branch it lives on, and its v1. */
export interface DraftCreateResult {
  workflow: WorkflowEntity;
  branchName: string;
  version: WorkflowVersionEntity;
  refWarnings: string[];
  /** The author gate's warnings about v1. */
  warnings: ValidationError[];
}

/** Workflow lifecycle: create from an IR document, delete, metadata save, tenancy attribution. */
@Injectable()
export class WorkflowLifecycleService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly versionsWrite: VersionsWriteService,
    private readonly envPointers: EnvPointersService,
    private readonly events: EventsService,
    private readonly catalog: ComposeCatalogService,
    private readonly triggerSignals: TriggerSignalsService,
  ) {}

  /**
   * Create a workflow as a DRAFT: v1 is minted by the ONE commit path, so it faces the same
   * author-time gate as every other version, and nothing goes live — release stays the explicit
   * Publish act (invariant #2).
   */
  async createDraft(input: DraftCreateInput, known?: AuthoringFacts): Promise<DraftCreateResult> {
    assertSavableSize(input.irDoc);
    const { user, activeOrgId: orgId } = input.principal;
    // The creator's workspace is the one the workflow is made in, so its commit reads these same facts.
    const facts = known ?? (await this.catalog.authoringFacts(input.irDoc, { userId: user.id, orgId }));
    // The gate runs before anything is written, so a refused document leaves no empty workflow behind.
    assertAuthoredIrValid(input.irDoc, facts);

    const { wf, branchName } = await this.dataSource.transaction(async (em) => {
      if (orgId) await lockOrgForWrite(em, orgId);
      const created = em.create(WorkflowEntity, {
        id: newId(),
        name: input.name,
        description: input.description ?? '',
        userId: user.id,
        orgId,
        source: 'generated',
        createdAt: now(),
        updatedAt: now(),
      });
      await em.save(WorkflowEntity, created);
      const branch = await this.versionsWrite.ensureDefaultBranch(em, created);
      await this.events.emit(em, {
        orgId,
        actorUserId: user.id,
        type: 'workflow.created',
        subjectType: 'workflow',
        subjectId: created.id,
        payload: { name: input.name, activated: false },
      });
      return { wf: created, branchName: branch.name };
    });

    const { version, refWarnings, warnings } = await this.versionsWrite.commit(
      {
        workflowId: wf.id,
        workflowIr: input.irDoc,
        branchName,
        commitMessage: input.commitMessage ?? 'Initial version',
        author: user.name,
        actorId: user.id,
        principal: input.principal,
      },
      facts,
    );
    return { workflow: wf, branchName, version, refWarnings, warnings };
  }

  /**
   * Create a workflow from an IR document. v1 goes live on create (the one exception to Save ≠ Live) — for
   * someone who may change what runs and did not ask for a draft; anyone else's is saved, and published later.
   */
  async deployCreateOnSarati(
    principal: Principal,
    irDoc: Record<string, unknown>,
    opts: DeployCreateOptions,
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(irDoc.nodes) || irDoc.nodes.length === 0) {
      throw new DomainError('workflow_json must be a WorkflowIR document with a non-empty nodes array');
    }
    // This route mints a version AND makes it live, so it faces the same author-time gate as commit —
    // otherwise a document refused at save is accepted straight into production here.
    const userId = principal.user.id;
    const orgId = principal.activeOrgId;
    assertSavableSize(irDoc);
    const facts = await this.catalog.authoringFacts(irDoc, { userId, orgId });
    const report = assertAuthoredIrValid(irDoc, facts);
    const name = typeof irDoc.name === 'string' && irDoc.name ? irDoc.name : 'Generated Workflow';
    const author = principal.user.name;

    if (
      !opts.live ||
      (await this.envPointers.promoteRightMissing(this.dataSource.manager, orgId, principal))
    ) {
      const draft = await this.createDraft(
        { principal, name, irDoc, commitMessage: 'Initial version' },
        facts,
      );
      return {
        workflow_id: draft.workflow.id,
        workflow_url: '',
        name,
        version_number: draft.version.versionNumber,
        is_live: false,
        activated: false,
        activation_error: null,
        ref_warnings: draft.refWarnings,
        warnings: draft.warnings,
      };
    }

    const workflowId = await this.dataSource.transaction(async (em) => {
      if (orgId) await lockOrgForWrite(em, orgId);
      const production = await this.envPointers.productionFor(em, orgId);
      const wf = em.create(WorkflowEntity, {
        id: newId(),
        name,
        description: '',
        userId,
        orgId,
        source: 'generated',
        createdAt: now(),
        updatedAt: now(),
      });
      await em.save(WorkflowEntity, wf);

      const branch = await this.versionsWrite.ensureDefaultBranch(em, wf);
      repairDocumentLayout(irDoc);
      const version = em.create(WorkflowVersionEntity, {
        id: newId(),
        workflowId: wf.id,
        versionNumber: 1,
        workflowJson: irDoc,
        workflowIr: irDoc,
        commitMessage: 'Initial version',
        author: author ?? null,
        authorId: author ? userId : null,
        branchId: branch.id,
        createdAt: now(),
      });
      await em.save(WorkflowVersionEntity, version);

      wf.activeVersionId = version.id;
      branch.headVersionId = version.id;
      await em.save(WorkflowEntity, wf);
      await em.save(WorkflowBranchEntity, branch);
      await this.envPointers.setPointer(em, wf.id, production, version.id);

      await em.save(
        em.create(WorkflowVersionTagEntity, {
          id: newId(),
          workflowId: wf.id,
          versionId: version.id,
          tag: 'latest',
          branchId: branch.id,
          activated: true,
          createdAt: now(),
        }),
      );

      await this.events.emit(em, {
        orgId,
        actorUserId: userId,
        type: 'workflow.created',
        subjectType: 'workflow',
        subjectId: wf.id,
        payload: { deployed: true },
      });

      return wf.id;
    });

    // The prod pointer moved (committed), so this route owes the same reconcile as promote — and
    // it WAITS for it, because the response below reports the activation rather than asserting it.
    await this.triggerSignals.reconcileNow(workflowId);
    const activation = await this.activationStateOf(workflowId);

    return {
      workflow_id: workflowId,
      workflow_url: '',
      name,
      version_number: 1,
      is_live: true,
      activated: activation.activated,
      activation_error: activation.error,
      // Broken data refs and the gate's warnings surface at save, not at run time.
      ref_warnings: report.ref_warnings,
      warnings: report.warnings,
    };
  }

  /** What the reconcile actually stood up: any activation left carrying an error is not live. */
  private async activationStateOf(workflowId: string): Promise<{ activated: boolean; error: string | null }> {
    const rows = await rawQuery<{ last_error: string | null }>(
      this.dataSource.manager,
      `SELECT last_error FROM runtime_trigger_activations WHERE workflow_id = $1 AND last_error IS NOT NULL`,
      [workflowId],
    );
    return { activated: rows.length === 0, error: rows[0]?.last_error ?? null };
  }

  async deleteWorkflow(workflowId: string, actorId: string | null): Promise<Record<string, unknown>> {
    const em = this.dataSource.manager;
    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    if (!wf) throw new DomainError(`Workflow ${workflowId} not found`, 404);

    await this.unpromoteEverywhere(wf, actorId);
    // With the pointers gone the reconcile tears every activation down at its provider.
    await this.triggerSignals.reconcileNow(wf.id);

    await this.dataSource.transaction(async (tx) => {
      await lockDeletable(tx, { workflowId: wf.id }, `'${wf.name}'`);
      await lockRunEnvironments(tx, wf.id);
      // The circular FKs must be broken before the cascade delete.
      await tx.query(
        `UPDATE workflows SET active_version_id = NULL, default_branch_id = NULL WHERE id = $1`,
        [wf.id],
      );
      await tx.query(`UPDATE workflow_branches SET head_version_id = NULL WHERE workflow_id = $1`, [wf.id]);
      await tx.query(`DELETE FROM workflows WHERE id = $1`, [wf.id]);
      await this.events.emit(tx, {
        orgId: wf.orgId,
        actorUserId: actorId,
        type: 'workflow.deleted',
        subjectType: 'workflow',
        subjectId: wf.id,
        payload: { name: wf.name },
      });
    });

    return { status: 'deleted' };
  }

  private unpromoteEverywhere(wf: WorkflowEntity, actorId: string | null): Promise<void> {
    return this.dataSource.transaction(async (tx) => {
      await lockWorkflowForPointerMove(tx, wf.id);
      await lockPointerEnvironments(tx, wf.id);
      const removed = await rawMutateReturning<{ environment: string }>(
        tx,
        `DELETE FROM workflow_env_pointers WHERE workflow_id = $1 RETURNING environment`,
        [wf.id],
      );
      await tx.query(`UPDATE workflows SET active_version_id = NULL WHERE id = $1`, [wf.id]);
      for (const { environment } of removed) {
        await this.events.emit(tx, {
          orgId: wf.orgId,
          actorUserId: actorId,
          type: 'workflow.unpromoted',
          subjectType: 'workflow',
          subjectId: wf.id,
          payload: { environment },
        });
      }
    });
  }

  /** Write only the given name and description, so a publish that lands meanwhile is never written back. */
  async saveWorkflowMeta(workflowId: string, meta: { name?: string; description?: string }): Promise<void> {
    const changes: Partial<WorkflowEntity> = { updatedAt: now() };
    if (meta.name !== undefined) changes.name = meta.name;
    if (meta.description !== undefined) changes.description = meta.description;
    const updated = await this.dataSource.manager.update(WorkflowEntity, { id: workflowId }, changes);
    if (!updated.affected) throw new DomainError(`Workflow ${workflowId} not found`, 404);
  }
}

import { Injectable } from '@nestjs/common';
import { MAX_DOC_NAME, repairDocumentLayout } from '../compose/apply-ops';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { authorshipOf } from '../auth/made-by';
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
import { isValueMissing, VARIABLES_NOT_SET } from '../environments/run-values';
import { EnvPointersService } from './env-pointers.service';
import { eventPayloadOf, type WorkflowSource } from './example-workflow';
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
  templateSlug?: string | null;
}

/** How a `POST /api/deploy` create asks for its v1. */
export interface DeployCreateOptions {
  /** False: v1 is a draft, whoever creates it. */
  live: boolean;
  /** The template it starts from; null for none. */
  templateSlug: string | null;
}

/** A workflow to create with its v1 live. */
export interface LiveCreateInput {
  /** The creator: identity, and the tenancy the workflow is attributed to (`activeOrgId`). */
  principal: Principal;
  irDoc: Record<string, unknown>;
  /** The server's own word for where it came from, never a request's; 'generated' when absent. */
  source?: WorkflowSource;
  templateSlug?: string | null;
}

/** A created workflow, the default branch it lives on, and its v1. */
export interface CreateResult {
  workflow: WorkflowEntity;
  branchName: string;
  version: WorkflowVersionEntity;
  refWarnings: string[];
  /** The author gate's warnings about v1. */
  warnings: ValidationError[];
}

function assertHasNodes(irDoc: Record<string, unknown>): void {
  if (!Array.isArray(irDoc.nodes) || irDoc.nodes.length === 0) {
    throw new DomainError('workflow_json must be a WorkflowIR document with a non-empty nodes array');
  }
}

/** Every way to name a workflow, so none leaves a name too long for its column to the database. */
function assertNameFits(name: string): void {
  // Counted as the column does, where an emoji is one character.
  const length = [...name].length;
  if (length > MAX_DOC_NAME) {
    throw new DomainError(
      `A workflow's name can have at most ${MAX_DOC_NAME} characters, and this one has ${length}. Choose a shorter one.`,
    );
  }
}

function nameOf(irDoc: Record<string, unknown>): string {
  return typeof irDoc.name === 'string' && irDoc.name ? irDoc.name : 'Generated Workflow';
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
  async createDraft(input: DraftCreateInput, known?: AuthoringFacts): Promise<CreateResult> {
    assertNameFits(input.name);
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
        templateSlug: input.templateSlug ?? null,
        createdAt: now(),
        updatedAt: now(),
      });
      await em.save(WorkflowEntity, created);
      const branch = await this.versionsWrite.ensureDefaultBranch(em, created);
      await this.events.emit(em, {
        orgId,
        by: input.principal,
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
        principal: input.principal,
        creates: true,
      },
      facts,
    );
    return { workflow: wf, branchName, version, refWarnings, warnings };
  }

  /**
   * Create a workflow from an IR document. v1 goes live on create (the one exception to Save ≠ Live) — for
   * someone who may change what runs and did not ask for a draft; anyone else's is saved, and published later, as is
   * one that reads a variable not set in production, with a warning that names it.
   */
  async deployCreateOnSarati(
    principal: Principal,
    irDoc: Record<string, unknown>,
    opts: DeployCreateOptions,
  ): Promise<Record<string, unknown>> {
    assertHasNodes(irDoc);
    assertSavableSize(irDoc);
    const facts = await this.catalog.authoringFacts(irDoc, {
      userId: principal.user.id,
      orgId: principal.activeOrgId,
    });
    const notLive: ValidationError[] = [];
    let live: CreateResult | null = null;
    if (opts.live) {
      try {
        live = await this.dataSource.transaction(async (em) => {
          return this.deployLiveIn(em, { principal, irDoc, templateSlug: opts.templateSlug }, facts);
        });
      } catch (err) {
        if (!isValueMissing(err)) throw err;
        notLive.push({ code: VARIABLES_NOT_SET, message: `Saved as a draft, not live: ${err.message}` });
      }
    }
    const created =
      live ??
      (await this.createDraft(
        {
          principal,
          name: nameOf(irDoc),
          irDoc,
          commitMessage: 'Initial version',
          templateSlug: opts.templateSlug,
        },
        facts,
      ));
    const activation = live
      ? await this.startTriggersOf(created.workflow.id)
      : { activated: false, error: null };

    return {
      workflow_id: created.workflow.id,
      workflow_url: '',
      name: created.workflow.name,
      version_number: created.version.versionNumber,
      is_live: live !== null,
      activated: activation.activated,
      activation_error: activation.error,
      // Broken data refs and the gate's warnings surface at save, not at run time.
      ref_warnings: created.refWarnings,
      warnings: [...notLive, ...created.warnings],
    };
  }

  /**
   * Create a workflow with its v1 live, inside the CALLER's transaction; with nothing written, null for someone who
   * may not change what runs and a refusal (`isValueMissing`) where production lacks a variable it reads. `facts` are
   * the author gate's, read before it opened, and once it has committed the caller owes {@link startTriggersOf}.
   */
  async deployLiveIn(
    em: EntityManager,
    { principal, irDoc, source = 'generated', templateSlug = null }: LiveCreateInput,
    facts: AuthoringFacts,
  ): Promise<CreateResult | null> {
    assertHasNodes(irDoc);
    const name = nameOf(irDoc);
    assertNameFits(name);
    // This mints a version AND makes it live, so it faces the same author-time gate as commit —
    // otherwise a document refused at save is accepted straight into production here.
    const report = assertAuthoredIrValid(irDoc, facts);
    const orgId = principal.activeOrgId;
    if (await this.envPointers.promoteRightMissing(em, orgId, principal)) return null;

    if (orgId) await lockOrgForWrite(em, orgId);
    const production = await this.envPointers.productionFor(em, orgId);
    await this.envPointers.holdVariables(em, production, irDoc);
    const wf = em.create(WorkflowEntity, {
      id: newId(),
      name,
      description: '',
      userId: principal.user.id,
      orgId,
      source,
      templateSlug,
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
      ...authorshipOf(principal),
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
      by: principal,
      type: 'workflow.created',
      subjectType: 'workflow',
      subjectId: wf.id,
      payload: eventPayloadOf(wf, { deployed: true }),
    });

    return {
      workflow: wf,
      branchName: branch.name,
      version,
      refWarnings: report.ref_warnings,
      warnings: report.warnings,
    };
  }

  /** Starts a new live workflow's triggers, once its create has committed, and WAITS, so its caller reports the activation rather than asserting it. */
  async startTriggersOf(workflowId: string): Promise<{ activated: boolean; error: string | null }> {
    await this.triggerSignals.reconcileNow(workflowId);
    return this.activationStateOf(workflowId);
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

  async deleteWorkflow(workflowId: string, actor: Principal | null): Promise<Record<string, unknown>> {
    const em = this.dataSource.manager;
    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    if (!wf) throw new DomainError(`Workflow ${workflowId} not found`, 404);

    await this.unpromoteEverywhere(wf, actor);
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
        by: actor,
        type: 'workflow.deleted',
        subjectType: 'workflow',
        subjectId: wf.id,
        payload: { name: wf.name },
      });
    });

    return { status: 'deleted' };
  }

  private unpromoteEverywhere(wf: WorkflowEntity, actor: Principal | null): Promise<void> {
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
          by: actor,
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
    if (meta.name !== undefined) {
      assertNameFits(meta.name);
      changes.name = meta.name;
    }
    if (meta.description !== undefined) changes.description = meta.description;
    const updated = await this.dataSource.manager.update(WorkflowEntity, { id: workflowId }, changes);
    if (!updated.affected) throw new DomainError(`Workflow ${workflowId} not found`, 404);
  }
}

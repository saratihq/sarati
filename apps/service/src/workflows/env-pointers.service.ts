import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { principalScopes, type Principal } from '../auth/principal';
import { scopeSatisfied } from '../auth/scopes';
import { DomainError } from '../common/domain-error';
import { runVerdict, type ValidationError } from '../compose/author-validation';
import { ConnectionsService } from '../connections/connections.service';
import { isIdShape } from '../database/ids';
import { rawMutate, rawQuery } from '../database/raw-query';
import { EnvironmentEntity } from '../database/entities/environment.entity';
import { OrganizationEntity } from '../database/entities/organization.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { WorkflowEnvPointerEntity } from '../database/entities/workflow-env-pointer.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import { environmentByName } from '../environments/env-lookup';
import { canonicalEnvName, ENV_NAME_SHAPE, PROD_ENV } from '../environments/env-name';
import { assertEnvSlotsCover, envSlotGaps, type EnvSlotGaps } from '../environments/env-slot-preflight';
import { EnvironmentsService } from '../environments/environments.service';
import { EventsService } from '../events/events.service';
import { OrgsService } from '../orgs/orgs.service';
import { TriggerSignalsService } from '../triggers/trigger-signals.service';
import { lockWorkflowForPointerMove } from './workflow-row-lock';

// Re-exported so existing importers (triggers, controllers) keep one source.
export { PROD_ENV };

/** Which environment a promote names: by id, which a rename cannot redirect, or by name, canonicalized. */
export type PromoteTarget = { environmentId: string } | { environment: string };

/** Where a pointer goes: the environment row an org workflow's pointer is on, held by the caller, or an org-less workflow's environment name. */
export type PointerEnvironment = EnvironmentEntity | string;

/** Environments that may only be promoted from the default branch. */
const MAIN_ONLY_ENVS = new Set([PROD_ENV, 'uat']);

/** What a caller does under an environment that takes the right to promote to it: move its pointer, or test a branch on its accounts. */
export type PromoteAct = 'move' | 'test';

/** What the right to promote is missing: a key's scope, or in a shared org an owner's or admin's role. */
export type PromoteRightMissing = 'scope' | 'role';

const PROMOTE_ACTS: Record<PromoteAct, { doing: (env: string) => string; instead: string }> = {
  move: { doing: (env) => `move the '${env}' pointer`, instead: '' },
  test: {
    doing: (env) => `test a branch under '${env}'`,
    instead: ', the same as promoting to it — test it on Default (your connections)',
  },
};

/** What one environment runs of one workflow; null when nothing is live there. */
export interface LiveVersion {
  workflowId: string;
  workflowName: string;
  environment: string;
  versionId: string | null;
}

/** One pointer as the workflow-detail response carries it. */
export interface EnvPointerView {
  environment: string;
  version_id: string;
  version_number: number;
}

/**
 * Per-environment live pointers: one row per (workflow, environment) says which version that env runs.
 * `workflows.active_version_id` is the prod row's LEGACY ALIAS — it must never drift, so every alias
 * write goes through `setPointer`, and prod reads fall back to it. Env names are lowercased at this seam.
 */
@Injectable()
export class EnvPointersService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly events: EventsService,
    private readonly orgs: OrgsService,
    private readonly environments: EnvironmentsService,
    private readonly triggerSignals: TriggerSignalsService,
    private readonly connections: ConnectionsService,
  ) {}

  /**
   * THE resolution seam every trigger fire path must go through: which version does `environment`
   * run? `null` env = prod. Null return = nothing promoted yet, so the caller skips the fire.
   */
  async resolveVersionId(
    em: EntityManager,
    wf: WorkflowEntity,
    environment: string | null,
  ): Promise<string | null> {
    const env = normalizeEnv(environment);
    const row = await em.findOne(WorkflowEnvPointerEntity, {
      where: { workflowId: wf.id, environment: env },
    });
    if (row) return row.versionId;
    // prod's legacy alias — pre-backfill rows keep resolving exactly as before.
    return env === PROD_ENV ? wf.activeVersionId : null;
  }

  /**
   * The version a CALLER's environment runs — the one answer for calling a workflow from anywhere
   * , so what an agent is offered and what actually executes can never be two versions.
   * `null` environmentId = Default, which runs production, exactly like a Default trigger fire.
   */
  async resolveVersionIdForCaller(
    em: EntityManager,
    wf: WorkflowEntity,
    environmentId: string | null,
  ): Promise<string | null> {
    if (!environmentId) return this.resolveVersionId(em, wf, null);
    const env = await em.findOne(EnvironmentEntity, { where: { id: environmentId } });
    return env ? this.resolveVersionIdForEnv(em, wf, env) : null;
  }

  /** The version an ENV ROW runs: prefers `environment_id`, falls back to a name-only pointer, then the prod alias. */
  async resolveVersionIdForEnv(
    em: EntityManager,
    wf: WorkflowEntity,
    env: EnvironmentEntity,
  ): Promise<string | null> {
    const rows = await rawQuery<{ version_id: string }>(em, envPointerSql('$1', '$2', '$3'), [
      wf.id,
      env.id,
      env.name,
    ]);
    return rows[0]?.version_id ?? prodAlias(env, wf.activeVersionId);
  }

  /** What every environment of a workspace runs of every workflow in it, by {@link resolveVersionIdForEnv}'s rule, production first. */
  async liveVersionsOf(em: EntityManager, orgId: string): Promise<LiveVersion[]> {
    const rows = await rawQuery<{
      workflow_id: string;
      workflow_name: string;
      active_version_id: string | null;
      environment: string;
      is_prod: boolean;
      version_id: string | null;
    }>(
      em,
      `SELECT w.id AS workflow_id, w.name AS workflow_name, w.active_version_id,
              e.name AS environment, e.is_prod,
              (${envPointerSql('w.id', 'e.id', 'e.name')}) AS version_id
         FROM workflows w
         JOIN environments e ON e.org_id = w.org_id
        WHERE w.org_id = $1
        ORDER BY w.name, w.id, e.is_prod DESC, e.name`,
      [orgId],
    );
    return rows.map((row) => ({
      workflowId: row.workflow_id,
      workflowName: row.workflow_name,
      environment: row.environment,
      versionId:
        row.version_id ?? prodAlias({ isProd: row.is_prod, name: row.environment }, row.active_version_id),
    }));
  }

  /** Move an environment's pointer (upsert) onto the environment the caller holds, never resolving or creating one; a prod move syncs the legacy alias in the SAME transaction. */
  async setPointer(
    em: EntityManager,
    workflowId: string,
    env: PointerEnvironment,
    versionId: string,
  ): Promise<void> {
    const row = typeof env === 'string' ? null : env;
    const name = typeof env === 'string' ? normalizeEnv(env) : env.name;
    // The env row is locked, so its name is current: the pointer is found by its id and carries that name.
    const moved = row
      ? await rawMutate(
          em,
          `UPDATE workflow_env_pointers SET version_id = $3, environment = $4, updated_at = now()
            WHERE workflow_id = $1 AND environment_id = $2`,
          [workflowId, row.id, versionId, row.name],
        )
      : 0;
    if (moved === 0) {
      await em.query(
        `INSERT INTO workflow_env_pointers (workflow_id, environment, version_id, updated_at, environment_id)
         VALUES ($1, $2, $3, now(), $4)
         ON CONFLICT (workflow_id, environment)
         DO UPDATE SET version_id = EXCLUDED.version_id, updated_at = now(),
                       environment_id = EXCLUDED.environment_id`,
        [workflowId, name, versionId, row?.id ?? null],
      );
    }
    if (name === PROD_ENV) {
      await em.query(`UPDATE workflows SET active_version_id = $2 WHERE id = $1`, [workflowId, versionId]);
    }
  }

  /** The production a publish, a restore or a first version moves, held FOR SHARE until the caller commits; 404 for an org without one. */
  productionFor(em: EntityManager, orgId: string | null): Promise<PointerEnvironment> {
    return orgId ? environmentByName(em, orgId, PROD_ENV, true) : Promise.resolve(PROD_ENV);
  }

  /**
   * Un-promote: delete the env's pointer, so its env-scoped triggers skip from the next fire.
   * Removing prod MUST also clear the legacy alias, or the prod fallback would keep resolving it.
   */
  async removePointer(
    workflowId: string,
    environmentId: string,
    actor: Principal,
  ): Promise<{ removed: true; environment: string }> {
    const result = await this.dataSource.transaction(async (em) => {
      await lockWorkflowForPointerMove(em, workflowId);
      const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
      if (!wf) throw new DomainError(`Workflow ${workflowId} not found`, 404);
      if (!wf.orgId) throw new DomainError('Environment not found', 404); // org-less: no env rows
      const env = await this.environments.byIdForOrg(em, wf.orgId, environmentId, 'pessimistic_read');
      await this.assertMayPromote(em, wf.orgId, env.name, actor);

      const removed = await rawMutate(
        em,
        `DELETE FROM workflow_env_pointers
          WHERE workflow_id = $1
            AND (environment_id = $2 OR (environment_id IS NULL AND lower(environment) = $3))`,
        [wf.id, env.id, env.name],
      );
      const isProd = env.isProd || env.name === PROD_ENV;
      // A pre-backfill prod promotion may live only in the alias — clearing it IS the removal then.
      const aliasHeldProd = isProd && wf.activeVersionId !== null;
      if (removed === 0 && !aliasHeldProd) {
        throw new DomainError(`Workflow is not promoted to '${env.name}'`, 404);
      }
      if (isProd) {
        await em.query(`UPDATE workflows SET active_version_id = NULL WHERE id = $1`, [wf.id]);
      }
      await this.events.emit(em, {
        orgId: wf.orgId,
        actorUserId: actor.user.id,
        type: 'workflow.unpromoted',
        subjectType: 'workflow',
        subjectId: wf.id,
        payload: { environment: env.name },
      });
      return { removed: true as const, environment: env.name };
    });
    // Pointer moved (committed) → reconcile this workflow's activations.
    await this.triggerSignals.enqueue(workflowId);
    return result;
  }

  /** The workflow's pointers, prod first — synthesized from the legacy alias when no prod row exists, so it always agrees with `resolveVersionId`. */
  async listPointers(wf: WorkflowEntity): Promise<EnvPointerView[]> {
    const rows = await rawQuery<{ environment: string; version_id: string; version_number: number }>(
      this.dataSource.manager,
      `SELECT p.environment, p.version_id, v.version_number::int
         FROM workflow_env_pointers p
         JOIN workflow_versions v ON v.id = p.version_id
        WHERE p.workflow_id = $1
        ORDER BY (p.environment <> 'production'), p.environment`,
      [wf.id],
    );
    const pointers: EnvPointerView[] = rows.map((r) => ({
      environment: r.environment,
      version_id: r.version_id,
      version_number: r.version_number,
    }));
    if (!pointers.some((p) => p.environment === PROD_ENV) && wf.activeVersionId) {
      const alias = await this.dataSource.manager.findOne(WorkflowVersionEntity, {
        where: { id: wf.activeVersionId },
      });
      if (alias) {
        pointers.unshift({
          environment: PROD_ENV,
          version_id: alias.id,
          version_number: alias.versionNumber,
        });
      }
    }
    return pointers;
  }

  /** Promote: point an environment the workspace has (a name it lacks is 404, never created) at a version; {@link MAIN_ONLY_ENVS} promote from the default branch only, an org workflow needs an owner/admin, and a re-promote writes nothing. */
  async promote(
    workflowId: string,
    target: PromoteTarget,
    versionId: string,
    actor: Principal,
  ): Promise<Record<string, unknown>> {
    if ('environment' in target && !ENV_NAME_SHAPE.test(target.environment)) {
      throw new DomainError('Invalid environment name', 400);
    }

    const { result, environmentId } = await this.dataSource.transaction(async (em) => {
      await lockWorkflowForPointerMove(em, workflowId);
      const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
      if (!wf) throw new DomainError(`Workflow ${workflowId} not found`, 404);

      const notFound = new DomainError(`Version ${versionId} not found for workflow ${workflowId}`, 404);
      if (!isIdShape(versionId)) throw notFound;
      const version = await em.findOne(WorkflowVersionEntity, {
        where: { id: versionId, workflowId: wf.id },
      });
      if (!version) throw notFound;

      // Taken first and held until commit: a rename or delete of it waits, and a name one took away is refused.
      const env = await this.promotedEnvironment(em, wf, target);
      const environment = typeof env === 'string' ? env : env.name;
      if (MAIN_ONLY_ENVS.has(environment) && wf.defaultBranchId && version.branchId !== wf.defaultBranchId) {
        throw new DomainError(
          `'${environment}' promotes from the default branch only — merge the branch first.`,
          400,
        );
      }
      await this.assertMayPromote(em, wf.orgId, environment, actor);
      const warnings = await this.assertEnvCanRun(em, env, version);

      const currentVersionId =
        typeof env === 'string'
          ? await this.resolveVersionId(em, wf, env)
          : await this.resolveVersionIdForEnv(em, wf, env);
      const previous = currentVersionId
        ? await em.findOne(WorkflowVersionEntity, { where: { id: currentVersionId } })
        : null;

      if (currentVersionId !== version.id) {
        await this.setPointer(em, wf.id, env, version.id);
        await this.events.emit(em, {
          orgId: wf.orgId,
          actorUserId: actor.user.id,
          type: 'workflow.promoted',
          subjectType: 'workflow',
          subjectId: wf.id,
          payload: { environment, version_number: version.versionNumber },
        });
      }

      return {
        result: {
          status: 'promoted',
          workflow_id: wf.id,
          environment,
          version_id: version.id,
          version_number: version.versionNumber,
          // What the env ran before this call (equals version_number on an idempotent re-promote).
          previous_version_number: previous?.versionNumber ?? null,
          warnings,
        },
        environmentId: typeof env === 'string' ? null : env.id,
      };
    });
    // Pointer moved (committed) → reconcile this workflow's activations.
    return { ...result, triggers: await this.triggerSignals.settle(workflowId, environmentId) };
  }

  // An org workflow's environment row, held FOR SHARE until commit; an org-less workflow has none, so only a name reaches it.
  private async promotedEnvironment(
    em: EntityManager,
    wf: WorkflowEntity,
    target: PromoteTarget,
  ): Promise<PointerEnvironment> {
    if ('environment' in target) {
      return wf.orgId
        ? environmentByName(em, wf.orgId, target.environment, true)
        : normalizeEnv(target.environment);
    }
    if (!wf.orgId) throw new DomainError('Environment not found', 404);
    return this.environments.byIdForOrg(em, wf.orgId, target.environmentId, 'pessimistic_read');
  }

  /** Refuse a promote, publish or restore of a version no live run of which can succeed (`runVerdict`), or whose steps or app triggers the environment's slots can't serve, by the run-as slot rule; creating a workflow asks neither here. Answers with what to warn of. */
  async assertEnvCanRun(
    em: EntityManager,
    env: PointerEnvironment,
    version: WorkflowVersionEntity,
  ): Promise<ValidationError[]> {
    const { problem, warnings } = runVerdict(version.workflowIr ?? version.workflowJson, version.workflowId);
    if (problem) {
      const { message, ...details } = problem;
      throw new DomainError(`Version ${version.versionNumber} can't run: ${message}`, 422, details);
    }
    if (typeof env === 'string') return warnings;
    await assertEnvSlotsCover(
      version.workflowIr ?? version.workflowJson,
      env,
      this.connections.accountsOn(em),
    );
    return warnings;
  }

  /** What `env`'s slots can't serve in `version`, the gaps `assertEnvCanRun` refuses; an org-less workflow's environment has no slots to ask. */
  async slotGapsFor(
    em: EntityManager,
    env: PointerEnvironment,
    version: WorkflowVersionEntity,
  ): Promise<EnvSlotGaps> {
    if (typeof env === 'string') return { triggers: [], steps: [] };
    return envSlotGaps(version.workflowIr ?? version.workflowJson, env, this.connections.accountsOn(em));
  }

  /** The ONE gate on what an environment runs: every pointer move, and a branch test under it, which runs unreviewed content on its accounts. */
  async assertMayPromote(
    em: EntityManager,
    orgId: string | null,
    environment: string,
    actor: Principal,
    act: PromoteAct = 'move',
  ): Promise<void> {
    const missing = await this.promoteRightMissing(em, orgId, actor);
    if (!missing) return;
    const { doing, instead } = PROMOTE_ACTS[act];
    throw new DomainError(
      missing === 'scope'
        ? `This API key is missing the "workflow:deploy" scope it takes to ${doing(environment)}${instead}`
        : `Only owners and admins can ${doing(environment)} in an organization${instead}`,
      403,
      { code: 'promote_not_permitted' },
    );
  }

  /** What this caller lacks to change what runs in this org: a key needs `workflow:deploy`, and anywhere but its owner's personal workspace the person an owner or admin. */
  async promoteRightMissing(
    em: EntityManager,
    orgId: string | null,
    actor: Principal,
  ): Promise<PromoteRightMissing | null> {
    if (!scopeSatisfied(principalScopes(actor), 'workflow:deploy')) return 'scope';
    if (!orgId) return null;
    const org = await em.findOne(OrganizationEntity, { where: { id: orgId } });
    if (!org || org.personalOwnerId === actor.user.id) return null;
    const role = await this.orgs.roleOf(em, actor.user.id, orgId);
    return role === 'owner' || role === 'admin' ? null : 'role';
  }
}

/** A workflow's pointer for an environment row, over SQL expressions: the one carrying the row's id, else one that carries only its name. */
function envPointerSql(workflowId: string, environmentId: string, environmentName: string): string {
  return `SELECT version_id FROM workflow_env_pointers
           WHERE workflow_id = ${workflowId}
             AND (environment_id = ${environmentId}
                  OR (environment_id IS NULL AND lower(environment) = ${environmentName}))
           ORDER BY (environment_id IS NULL)
           LIMIT 1`;
}

/** What production runs when it has no pointer row. */
function prodAlias(
  env: Pick<EnvironmentEntity, 'isProd' | 'name'>,
  activeVersionId: string | null,
): string | null {
  return env.isProd || env.name === PROD_ENV ? activeVersionId : null;
}

/** Env names are case-insensitive slugs — lowercase at the pointer seam (like tags). */
function normalizeEnv(environment: string | null): string {
  // canonicalEnvName maps the legacy 'prod' — old clients/scripts keep working.
  return canonicalEnvName(environment ?? PROD_ENV);
}

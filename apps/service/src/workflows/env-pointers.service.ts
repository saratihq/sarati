import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { principalScopes, type Principal } from '../auth/principal';
import { missingScope } from '../auth/scope-enforcer';
import { scopeSatisfied } from '../auth/scopes';
import { DomainError } from '../common/domain-error';
import { varsUsedBy } from '../compiler/vars-used';
import { type OnOneClick, runVerdict, type ValidationError } from '../compose/author-validation';
import { ComposeCatalogService } from '../compose/compose-catalog.service';
import { appName } from '../connections/app-name';
import { ConnectionsService } from '../connections/connections.service';
import { anAccount } from '../connections/environment-account-texts';
import { isIdShape } from '../database/ids';
import { rawMutate, rawQuery } from '../database/raw-query';
import { EnvironmentEntity } from '../database/entities/environment.entity';
import { OrganizationEntity } from '../database/entities/organization.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { WorkflowEnvPointerEntity } from '../database/entities/workflow-env-pointer.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import { environmentByName, type EnvironmentLock } from '../environments/env-lookup';
import { canonicalEnvName, ENV_NAME_SHAPE, PROD_ENV } from '../environments/env-name';
import {
  appNeedsOf,
  appsOnOneClick,
  appsRefused,
  assertEnvSlotsCover,
  envSlotGaps,
  type EnvSlotGaps,
} from '../environments/env-slot-preflight';
import { EnvironmentsService, type SlotChange } from '../environments/environments.service';
import { envPointerSql, prodAlias } from '../environments/live-versions';
import {
  holdValues,
  type MissingVariable,
  missingOf,
  missingRefusal,
  type ValuePlace,
  valuesAt,
} from '../environments/run-values';
import { assertNobodyElseUsed } from '../environments/shared-accounts';
import { EventsService } from '../events/events.service';
import { holdMember, lockOrgForWrite } from '../orgs/org-row-lock';
import { OrgsService } from '../orgs/orgs.service';
import { TriggerSignalsService } from '../triggers/trigger-signals.service';
import { lockWorkflowForPointerMove } from './workflow-row-lock';

// Re-exported so existing importers (triggers, controllers) keep one source.
export { PROD_ENV };

/** Which environment a promote names: by id, which a rename cannot redirect, or by name, canonicalized. */
export type PromoteTarget = { environmentId: string } | { environment: string };

/** Where a pointer goes: the environment row an org workflow's pointer is on, held by the caller, or an org-less workflow's environment name. */
export type PointerEnvironment = EnvironmentEntity | string;

function valuePlaceOf(env: PointerEnvironment): ValuePlace {
  return typeof env === 'string'
    ? { orgId: null, environment: env, environmentId: null }
    : { orgId: env.orgId, environment: env.name, environmentId: env.id };
}

/** Environments that may only be promoted from the default branch. */
const MAIN_ONLY_ENVS = new Set([PROD_ENV, 'uat']);

/** What a caller does that takes the right to promote: move an environment's pointer, test a branch on its accounts, or switch the workflow on or off, which every environment follows. */
export type PromoteAct = 'move' | 'test' | 'switch';

/** What the right to promote is missing: a key's scope, or in a shared org an owner's or admin's role. */
export type PromoteRightMissing = 'scope' | 'role';

const PROMOTE_ACTS: Record<PromoteAct, { doing: (env: string) => string; instead: string }> = {
  move: { doing: (env) => `move the '${env}' pointer`, instead: '' },
  test: {
    doing: (env) => `test a branch under '${env}'`,
    instead: ', the same as promoting to it — test it on Default (your connections)',
  },
  switch: { doing: () => 'switch a workflow on or off', instead: '' },
};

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
    private readonly catalog: ComposeCatalogService,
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

  /** The production a publish, a restore or a first version moves, held until the caller commits as {@link lockFor} its `accounts` says; 404 for an org without one. */
  productionFor(
    em: EntityManager,
    orgId: string | null,
    accounts: readonly SlotChange[] = [],
  ): Promise<PointerEnvironment> {
    return orgId ? environmentByName(em, orgId, PROD_ENV, lockFor(accounts)) : Promise.resolve(PROD_ENV);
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
        by: actor,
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

  /** Promote: point an environment the workspace has (a name it lacks is 404, never created) at a version; {@link MAIN_ONLY_ENVS} promote from the default branch only, an org workflow needs an owner/admin, and a re-promote writes nothing. `accounts` are set there with it or not at all ({@link setAccounts}). */
  async promote(
    workflowId: string,
    target: PromoteTarget,
    versionId: string,
    actor: Principal,
    accounts: readonly SlotChange[] = [],
  ): Promise<Record<string, unknown>> {
    if ('environment' in target && !ENV_NAME_SHAPE.test(target.environment)) {
      throw new DomainError('Invalid environment name', 400);
    }

    const oneClick = await this.catalog.oneClickAt({ workflowId });
    const { result, environmentId, reassigned } = await this.dataSource.transaction(async (em) => {
      await lockWorkflowForPointerMove(em, workflowId);
      const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
      if (!wf) throw new DomainError(`Workflow ${workflowId} not found`, 404);

      const notFound = new DomainError(`Version ${versionId} not found for workflow ${workflowId}`, 404);
      if (!isIdShape(versionId)) throw notFound;
      const version = await em.findOne(WorkflowVersionEntity, {
        where: { id: versionId, workflowId: wf.id },
      });
      if (!version) throw notFound;

      await this.holdOrgForAccounts(em, wf, accounts, actor);
      // Taken first and held until commit: a rename or delete of it waits, and a name one took away is refused.
      const env = await this.promotedEnvironment(em, wf, target, accounts);
      const environment = typeof env === 'string' ? env : env.name;
      if (MAIN_ONLY_ENVS.has(environment) && wf.defaultBranchId && version.branchId !== wf.defaultBranchId) {
        throw new DomainError(
          `'${environment}' promotes from the default branch only — merge the branch first.`,
          400,
        );
      }
      await this.assertMayPromote(em, wf.orgId, environment, actor);
      const reassigned = await this.setAccounts(em, env, version, accounts, actor);
      const warnings = await this.assertEnvCanRun(em, env, version, oneClick);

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
          by: actor,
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
          switched_off: wf.switchedOffAt !== null,
          // What the env ran before this call (equals version_number on an idempotent re-promote).
          previous_version_number: previous?.versionNumber ?? null,
          warnings,
        },
        environmentId: typeof env === 'string' ? null : env.id,
        reassigned,
      };
    });
    return { ...result, triggers: await this.settle(workflowId, environmentId, reassigned) };
  }

  /** After a pointer moved (committed): sets up this workflow's triggers, and with its accounts `reassigned` those of every other workflow the environment runs; answers how this one's stand. */
  async settle(
    workflowId: string,
    environmentId: string | null,
    reassigned: boolean,
  ): ReturnType<TriggerSignalsService['settle']> {
    const triggers = await this.triggerSignals.settle(workflowId, environmentId);
    if (reassigned && environmentId) await this.environments.enqueueEnvWorkflows(environmentId);
    return triggers;
  }

  /** Holds the org row of a release that brings accounts, then its person's member row, before {@link assertMayPromote} reads their role and before its environment and the accounts, as every write that sets one does (#20). */
  async holdOrgForAccounts(
    em: EntityManager,
    wf: WorkflowEntity,
    accounts: readonly SlotChange[],
    actor: Principal,
  ): Promise<void> {
    if (accounts.length === 0 || !wf.orgId) return;
    await lockOrgForWrite(em, wf.orgId);
    await holdMember(em, wf.orgId, actor.user.id);
  }

  /** Sets the accounts a release brings for its environment, in its transaction: after {@link assertMayPromote}, which people need no more than, and before {@link assertEnvCanRun} judges the version on them; one that takes a working account from another workflow there is refused too, and any refusal leaves nothing set. Answers whether a slot changed. */
  async setAccounts(
    em: EntityManager,
    env: PointerEnvironment,
    version: WorkflowVersionEntity,
    accounts: readonly SlotChange[],
    actor: Principal,
  ): Promise<boolean> {
    if (accounts.length === 0) return false;
    if (typeof env === 'string') {
      throw new DomainError(
        'This workflow is in no workspace, so its environments have no accounts to set',
        422,
      );
    }
    if (!mayWriteAccounts(actor))
      throw missingScope([ASSIGN_SCOPE], `it sets the accounts ${env.name} runs as`);
    const needed = new Set(
      (await appNeedsOf(version.workflowIr ?? version.workflowJson)).map(({ app }) => app),
    );
    const stray = accounts.find(({ app }) => !needed.has(app));
    if (stray) {
      throw new DomainError(
        `Version ${version.versionNumber} runs nothing as ${anAccount(appName(stray.app))}`,
        422,
      );
    }
    const open = appsRefused(await this.slotGapsFor(em, env, version));
    const filled = await this.environments.fillSlots(em, env, accounts, actor.user.id, open);
    const taken = filled.filter((slot) => slot.took_working).map(({ app }) => app);
    await assertNobodyElseUsed(em, env, version.workflowId, taken);
    return filled.length > 0;
  }

  /** Whether this caller may set the accounts of the org's environments with a release: the right to promote, and a key the scope that assigns one. */
  async maySetAccounts(em: EntityManager, orgId: string, actor: Principal): Promise<boolean> {
    return mayWriteAccounts(actor) && (await this.promoteRightMissing(em, orgId, actor)) === null;
  }

  // An org workflow's environment row, held until commit; an org-less workflow has none, so only a name reaches it.
  private async promotedEnvironment(
    em: EntityManager,
    wf: WorkflowEntity,
    target: PromoteTarget,
    accounts: readonly SlotChange[],
  ): Promise<PointerEnvironment> {
    if ('environment' in target) {
      return wf.orgId
        ? environmentByName(em, wf.orgId, target.environment, lockFor(accounts))
        : normalizeEnv(target.environment);
    }
    if (!wf.orgId) throw new DomainError('Environment not found', 404);
    return this.environments.byIdForOrg(em, wf.orgId, target.environmentId, lockFor(accounts));
  }

  /** Refuse a promote, publish or restore of a version no live run of which can succeed (`runVerdict`), whose steps or app triggers the environment's slots can't serve, by the run-as slot rule, or that reads a variable not set there ({@link holdVariables}); creating a workflow live asks only the last. `oneClick`: whether one-click accounts work in its workspace, for an environment without slots. Answers with what to warn of. */
  async assertEnvCanRun(
    em: EntityManager,
    env: PointerEnvironment,
    version: WorkflowVersionEntity,
    oneClick: boolean,
  ): Promise<ValidationError[]> {
    const document = version.workflowIr ?? version.workflowJson;
    const accounts = this.connections.accountsOn(em);
    let onOneClick: OnOneClick = () => oneClick;
    if (typeof env !== 'string') {
      const apps = await appsOnOneClick(document, env, accounts);
      onOneClick = (app) => apps.has(app);
    }
    const { problem, warnings } = runVerdict(document, onOneClick, version.workflowId);
    if (problem) {
      const { message, ...details } = problem;
      throw new DomainError(`Version ${version.versionNumber} can't run: ${message}`, 422, details);
    }
    if (typeof env !== 'string') {
      await assertEnvSlotsCover(document, env, accounts);
    }
    await this.holdVariables(em, env, document);
    return warnings;
  }

  /** Holds the variables `document` reads until the caller, who holds `env`, commits, so none is cleared or deleted before its pointer is seen; refuses (409) one that is not set there. */
  holdVariables(
    em: EntityManager,
    env: PointerEnvironment,
    document: Record<string, unknown>,
  ): Promise<void> {
    return holdValues(em, varsUsedBy(document), valuePlaceOf(env));
  }

  /** The variables `version` reads that have no value under `env`, and the refusal {@link holdVariables} would give for them; it holds nothing. */
  async missingVariablesFor(
    em: EntityManager,
    env: PointerEnvironment,
    version: WorkflowVersionEntity,
  ): Promise<{ missing: MissingVariable[]; refusal: DomainError | null }> {
    const place = valuePlaceOf(env);
    const missing = missingOf(
      varsUsedBy(version.workflowIr ?? version.workflowJson),
      await valuesAt(em, place),
    );
    return { missing, refusal: missingRefusal(missing, place) };
  }

  /** What `env`'s slots can't serve in `version`, the gaps `assertEnvCanRun` refuses; an org-less workflow's environment has no slots to ask. */
  async slotGapsFor(
    em: EntityManager,
    env: PointerEnvironment,
    version: WorkflowVersionEntity,
  ): Promise<EnvSlotGaps> {
    if (typeof env === 'string') return { triggers: [], steps: [], place: null };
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

// How a pointer move holds its environment, by its first lock on the row: FOR SHARE beside other moves, and alone where it takes an account's place, so nobody goes live on that one once its users are counted (#20).
function lockFor(accounts: readonly SlotChange[]): EnvironmentLock {
  return accounts.some(({ replaces }) => replaces !== null) ? 'for_no_key_update' : 'pessimistic_read';
}

// What assigning an environment's account takes of a key, on its own route too.
const ASSIGN_SCOPE = 'connection:write';

function mayWriteAccounts(actor: Principal): boolean {
  return scopeSatisfied(principalScopes(actor), ASSIGN_SCOPE);
}

/** Env names are case-insensitive slugs — lowercase at the pointer seam (like tags). */
function normalizeEnv(environment: string | null): string {
  // canonicalEnvName maps the legacy 'prod' — old clients/scripts keep working.
  return canonicalEnvName(environment ?? PROD_ENV);
}

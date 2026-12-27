import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import type { Principal } from '../auth/principal';
import { shapeKnownError } from '../common/all-exceptions.filter';
import { DomainError } from '../common/domain-error';
import { codeStepsWithVars, type StepSaid } from '../compiler/vars-used';
import { type ConnectionSummary, ConnectionsService } from '../connections/connections.service';
import { providersServing } from '../connections/run-as-account';
import type { EnvironmentEntity } from '../database/entities/environment.entity';
import type { WorkflowEntity } from '../database/entities/workflow.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import { isIdShape } from '../database/ids';
import { rawQuery } from '../database/raw-query';
import {
  type AccountGap,
  accountGapsOf,
  type AppNeed,
  appNeedsOf,
  appsRefusedWith,
  slotGapsRefusal,
} from '../environments/env-slot-preflight';
import { EnvironmentsService, type SlotView } from '../environments/environments.service';
import type { MissingVariable } from '../environments/run-values';
import { EnvPointersService } from './env-pointers.service';
import { WorkflowsReadService } from './workflows-read.service';

/** The account an environment runs one app of a version as, or what a release could set there. */
export interface VersionAccount {
  app: string;
  /** What is set there; null for none. */
  slot: SlotView | null;
  /** Why the version can't run there on that; null where it can. */
  why: string | null;
  /** The caller's own active accounts that serve every step and trigger of the app; none where the slot does, or where they may not set one. */
  choices: ConnectionSummary[];
  /** The one of them to start with: the one the steps name, else the only one; null where that is the caller's to say. */
  chosen: string | null;
  /** The steps name different accounts of the app, and an environment has one for it. */
  steps_differ: boolean;
  /** One of its triggers runs only on an account that uses its own credentials. */
  own_credentials: boolean;
  /** How many other workflows the environment runs use the app, where what is set can't run this version; else 0. */
  other_workflows: number;
}

/** Whether an environment has the accounts and the variables a version needs to go live there. */
export interface EnvReadiness {
  /** The environment judged, by its current name. */
  environment: { id: string; name: string };
  /** The version judged: the one asked about, else the default branch's head, which Publish releases when it names none. */
  version_id: string;
  version_number: number;
  /** The body Publish's 428 would carry for these slots, or null when they serve every app trigger and step. */
  refusal: Record<string, unknown> | null;
  /** What that refusal says, one app and reason at a time. */
  accounts_missing: AccountGap[];
  /** Each app the version needs an account for there, its triggers' first. */
  accounts: VersionAccount[];
  /** Whether the caller may set accounts there with a release. */
  may_assign: boolean;
  /** The workspace has somebody besides the caller, whose workflows run on these accounts too. */
  shared: boolean;
  /** The body Publish's 409 would carry for its variables, or null when each one the version reads is set. */
  variables_refusal: Record<string, unknown> | null;
  /** Those variables one by one, each with a step that reads it. */
  variables_missing: MissingVariable[];
  /** The Code steps that mention `$vars`: what they read is in none of the above, and nothing is refused for it. */
  code_steps_with_variables: StepSaid[];
}

/** A dry read of the checks Publish and promote make of an environment's accounts and variables. */
@Injectable()
export class EnvReadinessService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly environments: EnvironmentsService,
    private readonly envPointers: EnvPointersService,
    private readonly reads: WorkflowsReadService,
    private readonly connections: ConnectionsService,
  ) {}

  /** Whether the environment `environmentId` of `wf`'s own workspace is ready for its version `versionId`. */
  async readiness(
    wf: WorkflowEntity,
    environmentId: string,
    caller: Principal,
    versionId?: string,
  ): Promise<EnvReadiness> {
    if (!wf.orgId) throw new DomainError('Environment not found', 404);
    const em = this.dataSource.manager;
    const env = await this.environments.byIdForOrg(em, wf.orgId, environmentId);
    const version = await this.versionOf(em, wf, versionId);
    const slots = await this.envPointers.slotGapsFor(em, env, version);
    const variables = await this.envPointers.missingVariablesFor(em, env, version);
    const missing = accountGapsOf(slots);
    const mayAssign = await this.envPointers.maySetAccounts(em, wf.orgId, caller);
    return {
      environment: { id: env.id, name: env.name },
      version_id: version.id,
      version_number: version.versionNumber,
      refusal: bodyOf(slotGapsRefusal(slots)),
      accounts_missing: missing,
      accounts: await this.accountsOf(em, wf.id, env, version, missing, mayAssign ? caller.user.id : null),
      may_assign: mayAssign,
      shared: await othersIn(em, wf.orgId, caller.user.id),
      variables_refusal: bodyOf(variables.refusal),
      variables_missing: variables.missing,
      code_steps_with_variables: codeStepsWithVars(version.workflowIr ?? version.workflowJson),
    };
  }

  private async accountsOf(
    em: EntityManager,
    workflowId: string,
    env: EnvironmentEntity,
    version: WorkflowVersionEntity,
    missing: readonly AccountGap[],
    assigner: string | null,
  ): Promise<VersionAccount[]> {
    const document = version.workflowIr ?? version.workflowJson;
    const needs = await appNeedsOf(document);
    const slots = (await this.environments.slotsOf(em, env.orgId)).get(env.id) ?? [];
    const open = new Set(missing.map((gap) => gap.app));
    const serving = assigner ? await this.servingAccounts(em, assigner, document, env, [...open]) : [];
    const replaced = slots.filter((slot) => open.has(slot.app)).map((slot) => slot.app);
    const used = await this.usesElsewhere(em, env.id, workflowId, replaced);
    return needs.map((need) => {
      const { app, named, ownCredentials } = need;
      const choices = open.has(app)
        ? serving.filter(({ serves }) => serves.has(app)).map(({ account }) => account)
        : [];
      const why = missing.filter((gap) => gap.app === app).map((gap) => gap.why);
      return {
        app,
        slot: slots.find((slot) => slot.app === app) ?? null,
        why: why.length > 0 ? why.join(' ') : null,
        choices,
        chosen: startWith(need, choices),
        steps_differ: named.length > 1,
        own_credentials: ownCredentials,
        other_workflows: used.get(app) ?? 0,
      };
    });
  }

  // The person's own active accounts of `apps`, each with those of them it could be set for: the promote's own check, asked as if it were.
  private async servingAccounts(
    em: EntityManager,
    userId: string,
    document: unknown,
    env: EnvironmentEntity,
    apps: readonly string[],
  ): Promise<Array<{ account: ConnectionSummary; serves: ReadonlySet<string> }>> {
    if (apps.length === 0) return [];
    const providers = new Set(apps.flatMap(providersServing));
    const own = (await this.connections.list(userId)).filter(
      ({ status, provider }) => status === 'active' && providers.has(provider),
    );
    return Promise.all(
      own.map(async (account) => {
        const { id, provider, status, auth_type } = account;
        const asSlot = { id, provider, status, ownerUserId: userId, managed: auth_type === 'managed' };
        const refused = await appsRefusedWith(asSlot, document, env, this.connections.accountsOn(em));
        return { account, serves: new Set(apps.filter((app) => !refused.has(app))) };
      }),
    );
  }

  // How many workflows besides this one the environment runs that use each of `apps`.
  private async usesElsewhere(
    em: EntityManager,
    environmentId: string,
    workflowId: string,
    apps: readonly string[],
  ): Promise<Map<string, number>> {
    const uses = new Map(apps.map((app) => [app, 0]));
    if (apps.length === 0) return uses;
    const others = await rawQuery<{ document: unknown }>(
      em,
      `SELECT COALESCE(v.workflow_ir, v.workflow_json) AS document
         FROM workflow_env_pointers p JOIN workflow_versions v ON v.id = p.version_id
        WHERE p.environment_id = $1 AND p.workflow_id <> $2`,
      [environmentId, workflowId],
    );
    for (const { document } of others) {
      for (const { app } of await appNeedsOf(document)) {
        const count = uses.get(app);
        if (count !== undefined) uses.set(app, count + 1);
      }
    }
    return uses;
  }

  private async versionOf(
    em: EntityManager,
    wf: WorkflowEntity,
    versionId?: string,
  ): Promise<WorkflowVersionEntity> {
    if (versionId === undefined) {
      const head = await this.reads.getHeadVersion(wf);
      if (!head) throw new DomainError('Workflow has no version to publish', 400);
      return head;
    }
    const named = isIdShape(versionId)
      ? await em.findOne(WorkflowVersionEntity, { where: { id: versionId, workflowId: wf.id } })
      : null;
    if (!named) throw new DomainError(`Version ${versionId} not found for workflow ${wf.id}`, 404);
    return named;
  }
}

function startWith({ named }: AppNeed, choices: readonly ConnectionSummary[]): string | null {
  if (named.length > 1) return null;
  if (choices.length === 1) return choices[0]?.id ?? null;
  return choices.find(({ id }) => id === named[0])?.id ?? null;
}

async function othersIn(em: EntityManager, orgId: string, userId: string): Promise<boolean> {
  const others = await rawQuery(em, `SELECT 1 FROM org_members WHERE org_id = $1 AND user_id <> $2 LIMIT 1`, [
    orgId,
    userId,
  ]);
  return others.length > 0;
}

function bodyOf(refusal: DomainError | null): Record<string, unknown> | null {
  return refusal && (shapeKnownError(refusal)?.body ?? null);
}

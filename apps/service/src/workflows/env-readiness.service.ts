import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { shapeKnownError } from '../common/all-exceptions.filter';
import { DomainError } from '../common/domain-error';
import { codeStepsWithVars, type StepSaid } from '../compiler/vars-used';
import type { WorkflowEntity } from '../database/entities/workflow.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import { isIdShape } from '../database/ids';
import { type AccountGap, accountGapsOf, slotGapsRefusal } from '../environments/env-slot-preflight';
import { EnvironmentsService } from '../environments/environments.service';
import type { MissingVariable } from '../environments/run-values';
import { EnvPointersService } from './env-pointers.service';
import { WorkflowsReadService } from './workflows-read.service';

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
  ) {}

  /** Whether the environment `environmentId` of `wf`'s own workspace is ready for its version `versionId`. */
  async readiness(wf: WorkflowEntity, environmentId: string, versionId?: string): Promise<EnvReadiness> {
    if (!wf.orgId) throw new DomainError('Environment not found', 404);
    const em = this.dataSource.manager;
    const env = await this.environments.byIdForOrg(em, wf.orgId, environmentId);
    const version = await this.versionOf(em, wf, versionId);
    const slots = await this.envPointers.slotGapsFor(em, env, version);
    const variables = await this.envPointers.missingVariablesFor(em, env, version);
    return {
      environment: { id: env.id, name: env.name },
      version_id: version.id,
      version_number: version.versionNumber,
      refusal: bodyOf(slotGapsRefusal(slots)),
      accounts_missing: accountGapsOf(slots),
      variables_refusal: bodyOf(variables.refusal),
      variables_missing: variables.missing,
      code_steps_with_variables: codeStepsWithVars(version.workflowIr ?? version.workflowJson),
    };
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

function bodyOf(refusal: DomainError | null): Record<string, unknown> | null {
  return refusal && (shapeKnownError(refusal)?.body ?? null);
}

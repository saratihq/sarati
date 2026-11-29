import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { shapeKnownError } from '../common/all-exceptions.filter';
import { DomainError } from '../common/domain-error';
import type { WorkflowEntity } from '../database/entities/workflow.entity';
import { slotGapsRefusal } from '../environments/env-slot-preflight';
import { EnvironmentsService } from '../environments/environments.service';
import { EnvPointersService } from './env-pointers.service';
import { WorkflowsReadService } from './workflows-read.service';

/** Whether an environment's slots can run what Publish would release there. */
export interface EnvReadiness {
  /** The environment judged, by its current name. */
  environment: { id: string; name: string };
  /** The version judged: the default branch's head, which Publish releases when it names none. */
  version_id: string;
  version_number: number;
  /** The body Publish's 428 would carry for these slots, or null when they serve every app trigger and step. */
  refusal: Record<string, unknown> | null;
}

/** A dry read of the slot check Publish and promote make, asked of the version Publish would release. */
@Injectable()
export class EnvReadinessService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly environments: EnvironmentsService,
    private readonly envPointers: EnvPointersService,
    private readonly reads: WorkflowsReadService,
  ) {}

  /** `wf`'s readiness under the environment `environmentId` of its own workspace. */
  async readiness(wf: WorkflowEntity, environmentId: string): Promise<EnvReadiness> {
    if (!wf.orgId) throw new DomainError('Environment not found', 404);
    const em = this.dataSource.manager;
    const env = await this.environments.byIdForOrg(em, wf.orgId, environmentId);
    const version = await this.reads.getHeadVersion(wf);
    if (!version) throw new DomainError('Workflow has no version to publish', 400);
    const refusal = slotGapsRefusal(env, await this.envPointers.slotGapsFor(em, env, version));
    return {
      environment: { id: env.id, name: env.name },
      version_id: version.id,
      version_number: version.versionNumber,
      refusal: refusal ? (shapeKnownError(refusal)?.body ?? null) : null,
    };
  }
}

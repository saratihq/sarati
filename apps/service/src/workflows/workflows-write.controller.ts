import {
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  Patch,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { DomainError } from '../common/domain-error';
import type { WorkflowEntity } from '../database/entities/workflow.entity';
import type { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import type { SlotChange } from '../environments/environments.service';
import type { PolicyAction } from '../policy/policy.service';
import { EnvPointersService, type PromoteTarget } from './env-pointers.service';
import { VersionsWriteService } from './versions-write.service';
import { WorkflowLifecycleService } from './workflow-lifecycle.service';
import { type SwitchOffEffects, WorkflowSwitchService } from './workflow-switch.service';
import { WorkflowsReadService } from './workflows-read.service';
import { versionResponse } from './workflow-responses';
import { OpenToTeamKeys, Scope } from '../auth/scope.decorator';
import { WorkflowAccessService } from './workflow-access.service';

/** A version as the request that saved it answers: without the IR, diff and branch extras. */
function savedVersion(version: WorkflowVersionEntity): Record<string, unknown> {
  return {
    ...versionResponse(version),
    workflow_ir: null,
    ir_diff: null,
    diff: null,
    branch_name: null,
    parent_id: null,
  };
}

class WorkflowUpdateDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;
}

class CommitDto {
  @IsOptional()
  @IsObject()
  workflow_json?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  workflow_ir?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  branch = 'main';

  @IsOptional()
  @IsString()
  commit_message?: string;

  /** Optimistic concurrency: the head this edit is based on — if the branch has moved off it, the commit 409s. */
  @IsOptional()
  @IsString()
  base_version_id?: string;
}

class RollbackDto {
  @IsOptional()
  @IsString()
  commit_message?: string;

  /** The branch's head as the caller last saw it — if the branch has moved off it, nothing is rolled back and this 409s. */
  @IsOptional()
  @IsString()
  base_version_id?: string;
}

class ProtectionDto {
  @IsIn([true, false])
  is_protected!: boolean;
}

/** The most accounts a release sets, one for each app its version uses. */
const MOST_ACCOUNTS_SET = 200;

/** An account the release sets in its environment, with it or not at all. */
class AccountToSetDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  app!: string;

  /** One of the caller's own connections. */
  @IsUUID()
  connection_id!: string;

  /** What the environment had set for the app when the caller chose, null for nothing; another by now refuses the release (409). */
  @ValidateIf((body: AccountToSetDto) => body.replaces !== null)
  @IsUUID()
  replaces!: string | null;
}

function slotChanges(accounts: AccountToSetDto[] | null | undefined): SlotChange[] {
  const seen = new Set<string>();
  for (const { app } of accounts ?? []) {
    if (seen.has(app)) throw new DomainError(`accounts names ${app} twice`, 400);
    seen.add(app);
  }
  return (accounts ?? []).map(({ app, connection_id: connectionId, replaces }) => ({
    app,
    connectionId: connectionId.toLowerCase(),
    replaces: replaces?.toLowerCase() ?? null,
  }));
}

class PublishDto {
  /** Absent → publish the default branch's head (the newest saved version). */
  @IsOptional()
  @IsInt()
  @Min(1)
  version_number?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MOST_ACCOUNTS_SET)
  @ValidateNested({ each: true })
  @Type(() => AccountToSetDto)
  accounts?: AccountToSetDto[] | null;
}

class RestoreDto {
  @IsInt()
  @Min(1)
  version_number!: number;
}

class SwitchDto {
  @IsIn([true, false])
  on!: boolean;
}

class PromoteDto {
  /** The environment by id, which a rename cannot redirect. */
  @IsOptional()
  @IsUUID()
  environment_id?: string | null;

  /** The environment by name, canonicalized; required without `environment_id`. */
  @ValidateIf((body: PromoteDto) => body.environment_id == null)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  environment?: string | null;

  @IsString()
  version_id!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MOST_ACCOUNTS_SET)
  @ValidateNested({ each: true })
  @Type(() => AccountToSetDto)
  accounts?: AccountToSetDto[] | null;
}

function promoteTarget({ environment_id: environmentId, environment }: PromoteDto): PromoteTarget {
  if (environmentId == null) return { environment: environment as string };
  if (environment != null) {
    throw new DomainError('Name the environment by environment_id or by environment, not both', 400);
  }
  return { environmentId };
}

export { CommitDto, PromoteDto, ProtectionDto, PublishDto, RestoreDto, WorkflowUpdateDto };

/** The workflow write surface; every route passes the policy check. */
@Controller('api/workflows')
@UseGuards(AuthGuard)
export class WorkflowsWriteController {
  private readonly logger = new Logger(WorkflowsWriteController.name);

  constructor(
    private readonly reads: WorkflowsReadService,
    private readonly lifecycle: WorkflowLifecycleService,
    private readonly versionsWrite: VersionsWriteService,
    private readonly access: WorkflowAccessService,
    private readonly envPointers: EnvPointersService,
    private readonly switches: WorkflowSwitchService,
  ) {}

  @Scope('workflow:write')
  @Put(':workflowId')
  async update(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: WorkflowUpdateDto,
  ): Promise<Record<string, unknown>> {
    await this.authorize(req, workflowId, 'write');
    await this.lifecycle.saveWorkflowMeta(workflowId, { name: body.name, description: body.description });
    return this.reads.getWorkflow(workflowId);
  }

  @Scope('workflow:deploy')
  @Delete(':workflowId')
  async remove(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'manage');
    return this.lifecycle.deleteWorkflow(workflowId, principal);
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Scope('workflow:write')
  @OpenToTeamKeys()
  @Post(':workflowId/commit')
  async commit(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: CommitDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'propose');
    const { version, refWarnings, warnings, noChanges } = await this.versionsWrite.commit({
      workflowId,
      workflowJson: body.workflow_json ?? null,
      workflowIr: body.workflow_ir ?? null,
      branchName: body.branch,
      commitMessage: body.commit_message ?? null,
      principal,
      baseVersionId: body.base_version_id ?? null,
    });
    return { ...savedVersion(version), ref_warnings: refWarnings, warnings, no_changes: noChanges ?? false };
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Scope('workflow:deploy')
  @Post(':workflowId/versions/:versionNumber/rollback')
  async rollback(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('versionNumber', ParseIntPipe) versionNumber: number,
    @Body() body: RollbackDto,
    @Query('branch') branch?: string,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'write');
    const { version, noChanges } = await this.versionsWrite.rollback({
      workflowId,
      versionNumber,
      branchName: branch ?? null,
      principal,
      commitMessage: body.commit_message ?? null,
      baseVersionId: body.base_version_id ?? null,
    });
    return {
      status: noChanges ? 'no_changes' : 'rolled_back',
      new_version_number: version.versionNumber,
      rolled_back_to: versionNumber,
      ...(noChanges ? { no_changes: true } : {}),
      version: savedVersion(version),
    };
  }

  /** Publish (Save ≠ Live): move the live pointer to a version, defaulting to the default branch's head. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Scope('workflow:deploy')
  @Post(':workflowId/publish')
  async publish(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: PublishDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'deploy');
    return this.versionsWrite.publish(
      workflowId,
      body.version_number ?? null,
      principal,
      slotChanges(body.accounts),
    );
  }

  /** Promote: point an ENVIRONMENT at a version (publish ≡ promote-to-prod). Org workflows also need an owner/admin, enforced in the service. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Scope('workflow:deploy')
  @Post(':workflowId/promote')
  async promoteEnv(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: PromoteDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    const target = promoteTarget(body);
    await this.authorize(req, workflowId, 'deploy');
    return this.envPointers.promote(
      workflowId,
      target,
      body.version_id,
      principal,
      slotChanges(body.accounts),
    );
  }

  /** Layout patch: node moves are presentation, not history — the branch head is updated in place, no new version. */
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Scope('workflow:write')
  @OpenToTeamKeys()
  @Patch(':workflowId/layout')
  async patchLayout(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: { branch?: string; positions: Record<string, { x: number; y: number }> },
  ): Promise<{ updated: number }> {
    await this.authorize(req, workflowId, 'propose');
    return this.versionsWrite.patchLayout(workflowId, body.branch, body.positions, requirePrincipal(req));
  }

  /** Un-promote: remove an environment's pointer. Prod IS allowed (the client confirms "workflow goes dark"). */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Scope('workflow:deploy')
  @Delete(':workflowId/pointers/:environmentId')
  async removePointer(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('environmentId') environmentId: string,
  ): Promise<{ removed: true; environment: string }> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'deploy');
    return this.envPointers.removePointer(workflowId, environmentId, principal);
  }

  /** What switching the workflow off now would leave running and throw away. */
  @Scope('workflow:read')
  @Get(':workflowId/switch')
  async switchOffEffects(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
  ): Promise<SwitchOffEffects> {
    return this.switches.effectsOfOff(await this.authorize(req, workflowId, 'read'));
  }

  /** The on/off switch, one for every environment. Org workflows need an owner/admin, enforced in the service. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Scope('workflow:deploy')
  @Put(':workflowId/switch')
  async turn(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: SwitchDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'deploy');
    return this.switches.turn(workflowId, body.on, principal);
  }

  /** Restore: instant live-pointer move to an older version — distinct from rollback, which appends a new one. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Scope('workflow:deploy')
  @Post(':workflowId/restore')
  async restore(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: RestoreDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    await this.authorize(req, workflowId, 'deploy');
    return this.versionsWrite.restore(workflowId, body.version_number, principal);
  }

  private authorize(req: Request, workflowId: string, action: PolicyAction): Promise<WorkflowEntity> {
    return this.access.require(requirePrincipal(req), workflowId, action);
  }
}

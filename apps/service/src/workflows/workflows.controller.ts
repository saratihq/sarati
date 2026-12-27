import { Controller, Get, Param, ParseIntPipe, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal, requireScopeToo } from '../auth/principal';
import { ConfigService } from '@nestjs/config';
import { DomainError } from '../common/domain-error';
import { EncryptionService } from '../common/crypto/encryption.service';
import type { EnvConfig } from '../config/env.config';
import type { WorkflowEntity } from '../database/entities/workflow.entity';
import { CallableWorkflowsService } from './callable-workflows.service';
import { uniquelyNamed } from './unique-tool-names';
import { DiffService } from './diff.service';
import { EnvReadinessService } from './env-readiness.service';
import { VersionsReadService, type VersionRef } from './versions-read.service';
import { WorkflowsReadService } from './workflows-read.service';
import { OpenToTeamKeys, Scope } from '../auth/scope.decorator';
import { WorkflowAccessService } from './workflow-access.service';

/** The workflow read surface; EVERY workflow-scoped route passes the policy check. */
@Controller('api/workflows')
@UseGuards(AuthGuard)
export class WorkflowsController {
  constructor(
    private readonly reads: WorkflowsReadService,
    private readonly versions: VersionsReadService,
    private readonly diffs: DiffService,
    private readonly access: WorkflowAccessService,
    private readonly callableWorkflows: CallableWorkflowsService,
    private readonly envConfig: ConfigService<{ env: EnvConfig }, true>,
    private readonly encryption: EncryptionService,
    private readonly envReadiness: EnvReadinessService,
  ) {}

  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get()
  async list(
    @Req() req: Request,
    @Query('limit') limit = '50',
    @Query('offset') offset = '0',
  ): Promise<Record<string, unknown>> {
    return this.reads.listWorkflows(requirePrincipal(req), parseIntOr(limit, 50), parseIntOr(offset, 0));
  }

  /** What a step may call, judged in each environment. Declared BEFORE `:workflowId`, as `callable` is. */
  @Scope('workflow:read')
  @Get('callable-by-steps')
  async callableBySteps(@Req() req: Request): Promise<Record<string, unknown>> {
    const workflows = await this.callableWorkflows.listForSteps(requirePrincipal(req).activeOrgId);
    return {
      workflows: workflows.map((w) => ({
        workflow_id: w.workflowId,
        name: w.name,
        description: w.description,
        inputs: w.inputs,
        environments: w.environments,
      })),
    };
  }

  /** Declared BEFORE `:workflowId`, which would otherwise capture "callable" as an id. */
  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get('callable')
  async callable(@Req() req: Request): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    const workflows = await this.callableWorkflows.listFor(principal.activeOrgId);
    const shared = new Set(uniquelyNamed(workflows).clashes);
    return {
      workflows: workflows.map((w) => ({
        workflow_id: w.workflowId,
        name: w.name,
        description: w.description,
        inputs: w.inputs,
        name_shared: shared.has(w.name),
      })),
    };
  }

  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get(':workflowId')
  async get(@Req() req: Request, @Param('workflowId') workflowId: string): Promise<Record<string, unknown>> {
    await this.authorizeRead(req, workflowId);
    return this.reads.getWorkflow(workflowId);
  }

  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get(':workflowId/config')
  async config(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
  ): Promise<Record<string, unknown>> {
    await this.authorizeRead(req, workflowId);
    return this.reads.getConfig(workflowId);
  }

  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get(':workflowId/versions')
  async listVersions(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Query('branch') branch?: string,
  ): Promise<Record<string, unknown>> {
    await this.authorizeRead(req, workflowId);
    return this.versions.listVersions(workflowId, branch ?? null);
  }

  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get(':workflowId/versions/:versionNumber')
  async getVersion(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('versionNumber', ParseIntPipe) versionNumber: number,
    @Query('branch') branch?: string,
  ): Promise<Record<string, unknown>> {
    await this.authorizeRead(req, workflowId);
    return this.versions.getVersion(workflowId, versionNumber, branch ?? null);
  }

  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get(':workflowId/diff')
  async diff(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Query('from_version') fromVersion?: string,
    @Query('to_version') toVersion?: string,
    @Query('from_version_id') fromVersionId?: string,
    @Query('to_version_id') toVersionId?: string,
    @Query('branch') branch?: string,
    @Query('from_branch') fromBranch?: string,
    @Query('to_branch') toBranch?: string,
  ): Promise<Record<string, unknown>> {
    // Authorized inside the service, so the MCP surface hits the same check.
    return this.diffs.getDiff(
      requirePrincipal(req),
      workflowId,
      versionRef(fromVersionId, fromVersion, fromBranch ?? branch),
      versionRef(toVersionId, toVersion, toBranch ?? branch),
    );
  }

  /** Whether an environment has what a version needs to go live there: `version_id`'s, else the one Publish would release. It reads accounts, so a key needs `connection:read` too. */
  @Scope('workflow:read')
  @Get(':workflowId/environments/:environmentId/readiness')
  async readiness(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Param('environmentId') environmentId: string,
    @Query('version_id') versionId?: string,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    requireScopeToo(principal, 'connection:read');
    const wf = await this.authorizeRead(req, workflowId);
    return { ...(await this.envReadiness.readiness(wf, environmentId, principal, versionId)) };
  }

  /** 404 unknown, 403 not-yours; a NULL owner AND NULL org denies. */
  private authorizeRead(req: Request, workflowId: string): Promise<WorkflowEntity> {
    return this.access.require(requirePrincipal(req), workflowId, 'read');
  }
}

function parseIntOr(raw: string, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) ? n : fallback;
}

/**
 * A version id wins outright; a bare number is per-branch and carries whichever branch was named;
 * a branch named with no number means that branch's HEAD, which is the only thing it can mean.
 */
function versionRef(
  id: string | undefined,
  number: string | undefined,
  branch: string | undefined,
): VersionRef {
  if (id) return { id };
  if (number !== undefined && number !== '') return { number: parseIntOr(number, 0), branch: branch ?? null };
  if (branch) return { head: branch };
  throw new DomainError(
    'Name what to diff: from_version_id/to_version_id, from_branch/to_branch (their heads), or from_version/to_version with a branch.',
    400,
  );
}

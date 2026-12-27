import { Body, Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsObject } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { Scope } from '../auth/scope.decorator';
import { type ValidationError, warningsAtSteps } from '../compose/author-validation';
import { type AuthoringScope, ComposeCatalogService } from '../compose/compose-catalog.service';
import { WorkflowAccessService } from './workflow-access.service';

class CheckDto {
  @IsObject()
  workflow_json!: Record<string, unknown>;
}

interface Checked {
  warnings: ValidationError[];
}

/** What a save of a document would warn of, asked while it is edited. Nothing is saved. */
@Controller('api/workflows')
@UseGuards(AuthGuard)
export class WorkflowCheckController {
  constructor(
    private readonly catalog: ComposeCatalogService,
    private readonly access: WorkflowAccessService,
  ) {}

  /** A workflow that was never saved, judged in the workspace it would be made in. */
  // The editor waits a second after each change, so one tab stays within this.
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(200)
  @Scope('workflow:write', 'workflow:deploy')
  @Post('check')
  async checkNew(@Req() req: Request, @Body() body: CheckDto): Promise<Checked> {
    const principal = requirePrincipal(req);
    await this.access.requireCreate(principal, 'propose');
    return this.checked(body, { userId: principal.user.id, orgId: principal.activeOrgId });
  }

  // The editor waits a second after each change, so one tab stays within this.
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(200)
  @Scope('workflow:read')
  @Post(':workflowId/check')
  async check(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: CheckDto,
  ): Promise<Checked> {
    await this.access.require(requirePrincipal(req), workflowId, 'read');
    return this.checked(body, { workflowId }, workflowId);
  }

  private async checked(
    { workflow_json: ir }: CheckDto,
    at: AuthoringScope,
    workflowId?: string,
  ): Promise<Checked> {
    return { warnings: warningsAtSteps(ir, await this.catalog.authoringFacts(ir, at), workflowId) };
  }
}

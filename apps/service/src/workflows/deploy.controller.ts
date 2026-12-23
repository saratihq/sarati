import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsObject, IsOptional } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { WorkflowAccessService } from './workflow-access.service';
import { WorkflowLifecycleService } from './workflow-lifecycle.service';
import { Scope } from '../auth/scope.decorator';

class DeployDto {
  @IsObject()
  workflow_json!: Record<string, unknown>;

  /** False saves v1 as a draft whoever creates it; omitted, v1 goes live for a creator who may publish. */
  @IsOptional()
  @IsBoolean()
  live?: boolean;
}

/** Create a workflow from an IR document: v1 live for a creator who may publish, unless a draft is asked for. */
@Controller('api/deploy')
@UseGuards(AuthGuard)
export class DeployController {
  constructor(
    private readonly lifecycle: WorkflowLifecycleService,
    private readonly access: WorkflowAccessService,
  ) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Scope('workflow:write', 'workflow:deploy')
  @Post()
  async deploy(@Req() req: Request, @Body() body: DeployDto): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    const live = body.live !== false;
    await this.access.requireCreate(principal, live ? 'deploy' : 'propose');
    return this.lifecycle.deployCreateOnSarati(principal, body.workflow_json, { live });
  }
}

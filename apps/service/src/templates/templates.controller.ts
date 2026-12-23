import { Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { Scope } from '../auth/scope.decorator';
import { ExampleService } from './example.service';
import { TemplatesService } from './templates.service';

/** The template gallery: what ships with this build, and whether the caller's workspace can use each; and the example a person opens. */
@Controller('api/templates')
@UseGuards(AuthGuard)
export class TemplatesController {
  constructor(
    private readonly templates: TemplatesService,
    private readonly example: ExampleService,
  ) {}

  @Scope('workflow:read')
  @Get()
  async list(@Req() req: Request): Promise<Record<string, unknown>> {
    return { templates: await this.templates.list(requirePrincipal(req)) };
  }

  @Scope('workflow:read')
  @Get(':slug')
  async get(@Req() req: Request, @Param('slug') slug: string): Promise<Record<string, unknown>> {
    return { ...(await this.templates.get(requirePrincipal(req), slug)) };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Scope('workflow:write', 'workflow:deploy')
  @Post('example')
  @HttpCode(200)
  async openExample(@Req() req: Request): Promise<Record<string, unknown>> {
    return { workflow_id: await this.example.open(requirePrincipal(req)) };
  }
}

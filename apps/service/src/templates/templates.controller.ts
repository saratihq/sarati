import { Controller, Get, Param, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { Scope } from '../auth/scope.decorator';
import { TemplatesService } from './templates.service';

/** The template gallery: what ships with this build, and whether the caller's workspace can use each. */
@Controller('api/templates')
@UseGuards(AuthGuard)
export class TemplatesController {
  constructor(private readonly templates: TemplatesService) {}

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
}

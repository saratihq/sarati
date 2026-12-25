import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { IsArray, IsOptional, IsString } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { assertRecentlyVerified } from '../auth/reverification';
import { SessionOnly } from '../auth/scope.decorator';
import { CapabilityPath } from '../common/request-log-redaction';
import { AgentGrantsService, type RequestView } from './agent-grants.service';
import { OAUTH_PREFIX } from './urls';

class ApproveDto {
  @IsArray()
  @IsString({ each: true })
  scopes!: string[];

  /** The shared workspace to let it into, which `scopes` then names by `TEAM_SCOPES`; left out for the personal one. */
  @IsOptional()
  @IsString()
  workspace_id?: string;
}

/** A person's answer to an agent asking to connect: only a signed-in person gives one, and approving needs them to have confirmed it is them recently. */
@Controller(`${OAUTH_PREFIX}/requests`)
@UseGuards(AuthGuard)
@SessionOnly()
export class ConsentController {
  constructor(private readonly grants: AgentGrantsService) {}

  @CapabilityPath()
  @Get(':handle')
  read(@Req() req: Request, @Param('handle') handle: string): Promise<RequestView> {
    return this.grants.readRequest(requirePrincipal(req).user.id, handle);
  }

  @CapabilityPath()
  @HttpCode(200)
  @Post(':handle/approve')
  async approve(
    @Req() req: Request,
    @Param('handle') handle: string,
    @Body() body: ApproveDto,
  ): Promise<{ redirect_to: string }> {
    const principal = requirePrincipal(req);
    // An approval outlives every session, as a key does, so a stolen access token must not be enough to give one.
    assertRecentlyVerified(principal);
    const { scopes, workspace_id: workspaceId } = body;
    return {
      redirect_to: await this.grants.approve(principal.user.id, handle, scopes, workspaceId ?? null),
    };
  }

  @CapabilityPath()
  @HttpCode(200)
  @Post(':handle/deny')
  async deny(@Param('handle') handle: string): Promise<{ redirect_to: string }> {
    return { redirect_to: await this.grants.deny(handle) };
  }
}

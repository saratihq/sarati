import { Controller, Delete, Get, Param, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { Scope } from '../auth/scope.decorator';
import { AgentGrantsService, type ConnectedAgent } from './agent-grants.service';

/** The agents a person connected by signing in, as Settings lists them beside their API keys. */
@Controller('api/connected-agents')
@UseGuards(AuthGuard)
@Scope('key:manage')
export class ConnectedAgentsController {
  constructor(private readonly grants: AgentGrantsService) {}

  @Get()
  async list(@Req() req: Request): Promise<{ connected_agents: ConnectedAgent[] }> {
    return { connected_agents: await this.grants.connectedAgents(requirePrincipal(req).user.id) };
  }

  @Delete(':agentId')
  async disconnect(@Req() req: Request, @Param('agentId') agentId: string): Promise<{ status: string }> {
    await this.grants.disconnect(requirePrincipal(req).user.id, agentId);
    return { status: 'revoked' };
  }
}

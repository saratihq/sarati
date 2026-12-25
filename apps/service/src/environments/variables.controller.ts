import { Body, Controller, Delete, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { Allow, IsIn, IsObject, IsOptional, IsString } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { Scope } from '../auth/scope.decorator';
import { VARIABLE_TYPES, type VariableType } from '../runtime/variable-rules';
import type { LiveCodeStep } from './variable-in-use';
import { VariablesService, type VariableView } from './variables.service';
import { workspaceManager, workspaceMember } from './workspace-caller';

class ChangeVariableDto {
  /** The value under Default; null takes it away. */
  @Allow()
  default_value?: unknown;

  /** Values by environment id; null takes one away. */
  @IsOptional()
  @IsObject()
  values?: Record<string, unknown>;
}

class CreateVariableDto extends ChangeVariableDto {
  @IsString()
  name!: string;

  @IsIn(VARIABLE_TYPES)
  type!: VariableType;
}

/** The active workspace's variables: reads need membership, changes the right to promote (owner or admin, and a key's `workflow:deploy`). */
@Controller('api/variables')
@UseGuards(AuthGuard)
export class VariablesController {
  constructor(private readonly variables: VariablesService) {}

  @Scope('workflow:read')
  @Get()
  async list(@Req() req: Request): Promise<{ variables: VariableView[] }> {
    return { variables: await this.variables.list(workspaceMember(req, 'variables').orgId) };
  }

  // No variable's name has a hyphen, so none is ever hidden behind this.
  @Scope('workflow:read')
  @Get('code-steps')
  async codeSteps(@Req() req: Request): Promise<{ code_steps: LiveCodeStep[] }> {
    return { code_steps: await this.variables.codeSteps(workspaceMember(req, 'variables').orgId) };
  }

  @Scope('workflow:deploy')
  @Post()
  create(@Req() req: Request, @Body() body: CreateVariableDto): Promise<VariableView> {
    return this.variables.create(workspaceManager(req, 'variables'), body.name, body.type, body);
  }

  @Scope('workflow:deploy')
  @Patch(':name')
  change(
    @Req() req: Request,
    @Param('name') name: string,
    @Body() body: ChangeVariableDto,
  ): Promise<VariableView> {
    return this.variables.change(workspaceManager(req, 'variables'), name, body);
  }

  @Scope('workflow:deploy')
  @Delete(':name')
  async remove(@Req() req: Request, @Param('name') name: string): Promise<{ removed: true }> {
    await this.variables.remove(workspaceManager(req, 'variables'), name);
    return { removed: true };
  }
}

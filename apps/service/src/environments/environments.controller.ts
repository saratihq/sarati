import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { DomainError } from '../common/domain-error';
import { isAppSlug } from '../runtime/app-slug';
import { EnvironmentsService, type EnvironmentView } from './environments.service';
import { Scope } from '../auth/scope.decorator';
import { workspaceManager, workspaceMember } from './workspace-caller';

class CreateEnvironmentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;
}

class ConfirmedUrlChangeDto {
  @IsUUID()
  workflow_id!: string;

  @IsIn(['webhook', 'chat'])
  trigger!: 'webhook' | 'chat';

  @IsString()
  from!: string;

  @IsString()
  to!: string;
}

class RenameEnvironmentDto extends CreateEnvironmentDto {
  /** The `url_changes` a 409 listed, sent back to rename anyway; a trigger missing from it is listed again. */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ConfirmedUrlChangeDto)
  confirm_url_changes?: ConfirmedUrlChangeDto[];
}

class AssignSlotDto {
  @IsUUID()
  connection_id!: string;
}

/** The longest app slug a slot names. */
const MAX_APP_SLUG = 120;

/** Env lifecycle + slot curation for the active org: reads need membership, writes owner/admin. */
@Controller('api/environments')
@UseGuards(AuthGuard)
export class EnvironmentsController {
  constructor(private readonly environments: EnvironmentsService) {}

  @Scope('workflow:read')
  @Get()
  async list(@Req() req: Request): Promise<{ environments: EnvironmentView[] }> {
    const { orgId } = workspaceMember(req, 'environments');
    return { environments: await this.environments.list(orgId) };
  }

  @Scope('workflow:deploy')
  @Post()
  create(@Req() req: Request, @Body() body: CreateEnvironmentDto): Promise<{ id: string; name: string }> {
    const { orgId, principal } = workspaceManager(req, 'environments');
    return this.environments.create(orgId, body.name, principal);
  }

  @Scope('workflow:deploy')
  @Patch(':id')
  rename(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: RenameEnvironmentDto,
  ): Promise<{ id: string; name: string }> {
    const { orgId, principal } = workspaceManager(req, 'environments');
    return this.environments.rename(orgId, id, body.name, principal, body.confirm_url_changes ?? null);
  }

  @Scope('workflow:deploy')
  @Delete(':id')
  remove(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<{ removed_pointers: number; unbound_triggers: number }> {
    const { orgId, principal } = workspaceManager(req, 'environments');
    return this.environments.remove(orgId, id, principal);
  }

  /** Assign/replace a slot: (env, app) → one of the caller's pool connections. */
  @Scope('connection:write')
  @Put(':id/slots/:app')
  assignSlot(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('app') app: string,
    @Body() body: AssignSlotDto,
  ): Promise<{ replaced_connection_id: string | null; also_in_environments: string[] }> {
    const { orgId, principal } = workspaceManager(req, 'environments');
    return this.environments.assignSlot(orgId, id, this.validApp(app), body.connection_id, principal.user.id);
  }

  @Scope('connection:write')
  @Delete(':id/slots/:app')
  async emptySlot(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('app') app: string,
  ): Promise<{ removed: true }> {
    const { orgId } = workspaceManager(req, 'environments');
    await this.environments.emptySlot(orgId, id, this.validApp(app));
    return { removed: true };
  }

  private validApp(app: string): string {
    if (!isAppSlug(app) || app.length > MAX_APP_SLUG) throw new DomainError('Invalid app slug', 400);
    return app;
  }
}

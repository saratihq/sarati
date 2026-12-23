import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Logger,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import {
  isOrgPinned,
  reachesOrg,
  requirePrincipal,
  scopedToOtherOrg,
  type Principal,
} from '../auth/principal';
import { DomainError } from '../common/domain-error';
import { CapabilityPath } from '../common/request-log-redaction';
import type { EnvConfig } from '../config/env.config';
import {
  ASSIGNABLE_ORG_ROLES,
  type AssignableOrgRole,
  type OrganizationEntity,
  type OrgRole,
} from '../database/entities/organization.entity';
import type { UserEntity } from '../database/entities/user.entity';
import { MailError } from '../mail/mail-errors';
import { Mailer } from '../mail/mailer';
import { inviteMail } from '../mail/templates/invite';
import { OrgAgentsService, type WorkspaceAgent } from './org-agents.service';
import { OrgManagementService, type CreatedInvite, type OrgSummary } from './org-management.service';
import { Scope, SessionOnly } from '../auth/scope.decorator';

class CreateOrgDto {
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name!: string;
}

class RenameOrgDto {
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name!: string;
}

class ChangeRoleDto {
  @IsIn(ASSIGNABLE_ORG_ROLES)
  role!: AssignableOrgRole;
}

class TransferOwnershipDto {
  @IsString()
  user_id!: string;
}

class SetAgentsDto {
  @IsBoolean()
  paused!: boolean;
}

class CreateInviteDto {
  /** Checked by the service, which answers `email_invalid` for an address no sign-up could hold. */
  @IsString()
  email!: string;

  @IsOptional()
  @IsIn(ASSIGNABLE_ORG_ROLES)
  role?: AssignableOrgRole;
}

/** Org administration; role POLICY lives here (members read, owners/admins manage, owners assign roles). */
@Controller('api/orgs')
@UseGuards(AuthGuard)
export class OrgsController {
  private readonly logger = new Logger(OrgsController.name);

  constructor(
    private readonly mgmt: OrgManagementService,
    private readonly agents: OrgAgentsService,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly mailer: Mailer,
  ) {}

  @Scope('workflow:read')
  @Get()
  async list(@Req() req: Request): Promise<{ orgs: OrgSummary[] }> {
    const principal = requirePrincipal(req);
    const orgs = await this.mgmt.listOrgs(principal.user.id);
    return { orgs: orgs.filter((org) => reachesOrg(principal, org.id)) };
  }

  @Scope('org:manage')
  @Post()
  async create(@Req() req: Request, @Body() body: CreateOrgDto): Promise<OrgSummary> {
    const principal = requirePrincipal(req);
    this.requireUnpinned(principal);
    return this.mgmt.createOrg(principal.user.id, body.name);
  }

  /** Whether whoever is signed in already belongs to the org a link invites to, its invite spent or not. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @SessionOnly()
  @CapabilityPath()
  @Get('invites/:token/membership')
  membership(@Req() req: Request, @Param('token') token: string): Promise<{ org_id: string; name: string }> {
    return this.mgmt.memberThroughInvite(requirePrincipal(req).user.id, token);
  }

  /** The link finds the invite; only the account at the address it was sent to joins. */
  @HttpCode(200)
  @Scope('org:manage')
  @CapabilityPath()
  @Post('invites/:token/accept')
  async accept(
    @Req() req: Request,
    @Param('token') token: string,
  ): Promise<{ org_id: string; name: string }> {
    const principal = requirePrincipal(req);
    this.requireUnpinned(principal);
    return this.mgmt.acceptInvite(principal.user.id, token);
  }

  @Scope('org:manage')
  @Patch(':id')
  async rename(
    @Req() req: Request,
    @Param('id') orgId: string,
    @Body() body: RenameOrgDto,
  ): Promise<OrgSummary> {
    const principal = requirePrincipal(req);
    const { org, role } = await this.requireManager(orgId, principal);
    return this.mgmt.renameOrg(org, principal.user.id, role, body.name);
  }

  /** Delete a whole organization — owner-only; refuses while workflows remain. */
  @Scope('org:manage')
  @Delete(':id')
  async deleteOrg(@Req() req: Request, @Param('id') orgId: string): Promise<{ status: string }> {
    const principal = requirePrincipal(req);
    const { org, role } = await this.requireMember(orgId, principal);
    if (role !== 'owner') throw new DomainError('Only an owner can delete the organization', 403);
    await this.mgmt.deleteOrg(org, principal.user.id);
    return { status: 'deleted' };
  }

  @Scope('org:manage')
  @Get(':id/members')
  async members(
    @Req() req: Request,
    @Param('id') orgId: string,
  ): Promise<{ members: Array<Record<string, unknown>> }> {
    const { org } = await this.requireMember(orgId, requirePrincipal(req));
    return { members: await this.mgmt.listMembers(org.id) };
  }

  @Scope('org:manage')
  @Patch(':id/members/:userId')
  async changeRole(
    @Req() req: Request,
    @Param('id') orgId: string,
    @Param('userId') userId: string,
    @Body() body: ChangeRoleDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    const { org, role } = await this.requireMember(orgId, principal);
    if (role !== 'owner') throw new DomainError('Only owners can change member roles', 403);
    return this.mgmt.changeRole(org, principal.user.id, userId, body.role);
  }

  /** Hand off ownership: caller (an owner) steps down to admin, target becomes owner. */
  @Scope('org:manage')
  @Post(':id/transfer-ownership')
  async transferOwnership(
    @Req() req: Request,
    @Param('id') orgId: string,
    @Body() body: TransferOwnershipDto,
  ): Promise<OrgSummary> {
    const principal = requirePrincipal(req);
    const { org, role } = await this.requireMember(orgId, principal);
    if (role !== 'owner') throw new DomainError('Only an owner can transfer ownership', 403);
    return this.mgmt.transferOwnership(org, principal.user.id, body.user_id);
  }

  @Scope('org:manage')
  @Delete(':id/members/:userId')
  async removeMember(
    @Req() req: Request,
    @Param('id') orgId: string,
    @Param('userId') userId: string,
  ): Promise<{ status: string }> {
    const principal = requirePrincipal(req);
    const isSelf = userId === principal.user.id;
    // Anyone may remove THEMSELVES (leave); removing others is owner/admin.
    const { org } = isSelf
      ? await this.requireMember(orgId, principal)
      : await this.requireManager(orgId, principal);
    await this.mgmt.removeMember(org, principal.user.id, userId);
    return { status: isSelf ? 'left' : 'removed' };
  }

  @Scope('org:manage')
  @Get(':id/invites')
  async invites(
    @Req() req: Request,
    @Param('id') orgId: string,
  ): Promise<{ invites: Array<Record<string, unknown>> }> {
    const { org, role } = await this.requireManager(orgId, requirePrincipal(req));
    return { invites: await this.mgmt.listInvites(org.id, role) };
  }

  @Scope('org:manage')
  @Post(':id/invites')
  async invite(
    @Req() req: Request,
    @Param('id') orgId: string,
    @Body() body: CreateInviteDto,
  ): Promise<Record<string, unknown>> {
    const principal = requirePrincipal(req);
    const { org, role } = await this.requireManager(orgId, principal);
    const inviteRole = body.role ?? 'member';
    if (inviteRole === 'owner' && role !== 'owner')
      throw new DomainError('Only owners can invite an owner', 403);
    const created = await this.mgmt.createInvite(
      org,
      principal.user.id,
      body.email,
      inviteRole,
      this.mailer.delivers,
      this.config.get('env', { infer: true }).openSignup,
    );
    const { invite } = created;
    const emailed = await this.emailInvite(created, org, principal.user);
    return { id: invite.id, email: invite.email, role: invite.role, token: invite.token, emailed };
  }

  @Scope('org:manage')
  @Delete(':id/invites/:inviteId')
  async revokeInvite(
    @Req() req: Request,
    @Param('id') orgId: string,
    @Param('inviteId') inviteId: string,
  ): Promise<{ status: string }> {
    const principal = requirePrincipal(req);
    const { org } = await this.requireManager(orgId, principal);
    await this.mgmt.revokeInvite(org.id, principal.user.id, inviteId);
    return { status: 'revoked' };
  }

  /** The agents members let work here, and whether they are turned off; every member may read it. */
  @SessionOnly()
  @Get(':id/agents')
  async listAgents(
    @Req() req: Request,
    @Param('id') orgId: string,
  ): Promise<{ paused: boolean; agents: WorkspaceAgent[] }> {
    const principal = requirePrincipal(req);
    const { org, role } = await this.requireMember(orgId, principal);
    return this.agents.list(org, { userId: principal.user.id, role });
  }

  /** Turns every agent here off or on again. A session's alone, so no agent and no key turns them back on. */
  @SessionOnly()
  @Put(':id/agents')
  async setAgents(
    @Req() req: Request,
    @Param('id') orgId: string,
    @Body() body: SetAgentsDto,
  ): Promise<{ paused: boolean }> {
    const principal = requirePrincipal(req);
    const { org } = await this.requireManager(orgId, principal);
    await this.agents.setPaused(org, principal.user.id, body.paused);
    return { paused: body.paused };
  }

  @SessionOnly()
  @Delete(':id/agents/:agentId')
  async revokeAgent(
    @Req() req: Request,
    @Param('id') orgId: string,
    @Param('agentId') agentId: string,
  ): Promise<{ status: string }> {
    const principal = requirePrincipal(req);
    const { org, role } = await this.requireMember(orgId, principal);
    await this.agents.revoke(org, { userId: principal.user.id, role }, agentId);
    return { status: 'revoked' };
  }

  // The token is in the response either way, so a failing mail provider never fails the invite.
  private async emailInvite(
    { invite, capped }: CreatedInvite,
    org: OrganizationEntity,
    inviter: UserEntity,
  ): Promise<boolean> {
    if (capped) {
      this.logger.warn(`Invite ${invite.id} was not emailed: ${capped}`);
      return false;
    }
    try {
      const receipt = await this.mailer.send(
        { purpose: 'invite', ref: invite.id, to: invite.email, idempotencyKey: `invite:${invite.id}` },
        () =>
          inviteMail({
            orgName: org.name,
            inviterName: inviter.name,
            role: invite.role,
            token: invite.token,
            expiresAt: invite.expiresAt,
            frontendUrl: this.config.get('env', { infer: true }).frontendUrl,
          }),
      );
      return receipt.sent;
    } catch (err) {
      if (err instanceof MailError) return false;
      throw err;
    }
  }

  /** 404 unknown org; 403 non-member (an org's existence is not probeable). */
  private async requireMember(
    orgId: string,
    principal: Principal,
  ): Promise<{ org: OrganizationEntity; role: OrgRole }> {
    const org = await this.mgmt.orgById(orgId);
    const membership = await this.mgmt.membershipOf(org.id, principal.user.id);
    if (!membership) throw new DomainError('Not a member of this organization', 403);
    if (!reachesOrg(principal, org.id)) throw new DomainError(scopedToOtherOrg(principal), 403);
    return { org, role: membership.role };
  }

  private requireUnpinned(principal: Principal): void {
    if (isOrgPinned(principal)) throw new DomainError(scopedToOtherOrg(principal), 403);
  }

  private async requireManager(
    orgId: string,
    principal: Principal,
  ): Promise<{ org: OrganizationEntity; role: OrgRole }> {
    const found = await this.requireMember(orgId, principal);
    if (found.role !== 'owner' && found.role !== 'admin') {
      throw new DomainError('Only owners and admins can manage this organization', 403);
    }
    return found;
  }
}

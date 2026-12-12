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
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IsEmail, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import {
  isOrgPinned,
  KEY_SCOPED_TO_OTHER_ORG,
  reachesOrg,
  requirePrincipal,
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
import { MailError } from '../mail/mail-errors';
import { Mailer } from '../mail/mailer';
import { inviteMail } from '../mail/templates/invite';
import { OrgManagementService, type CreatedInvite, type OrgSummary } from './org-management.service';
import { Scope } from '../auth/scope.decorator';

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

class CreateInviteDto {
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @IsOptional()
  @IsIn(ASSIGNABLE_ORG_ROLES)
  role?: AssignableOrgRole;
}

/** An org's invites are emailed while it has made fewer than this many in the last 24 hours. */
export const INVITES_MAILED_PER_ORG_PER_DAY = 50;

/** Org administration; role POLICY lives here (members read, owners/admins manage, owners assign roles). */
@Controller('api/orgs')
@UseGuards(AuthGuard)
export class OrgsController {
  private readonly logger = new Logger(OrgsController.name);

  constructor(
    private readonly mgmt: OrgManagementService,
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
    const created = await this.mgmt.createInvite(org, principal.user.id, body.email, inviteRole);
    const { invite } = created;
    const emailed = await this.emailInvite(created, org, principal.user.name);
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

  // The token is in the response either way, so a failing mail provider never fails the invite.
  private async emailInvite(
    { invite, madeInLastDay }: CreatedInvite,
    org: OrganizationEntity,
    inviterName: string,
  ): Promise<boolean> {
    if (this.mailer.delivers && madeInLastDay >= INVITES_MAILED_PER_ORG_PER_DAY) {
      this.logger.warn(
        `Invite ${invite.id} was not emailed: organization ${org.id} has made ${INVITES_MAILED_PER_ORG_PER_DAY} invites in the last 24 hours`,
      );
      return false;
    }
    const message = inviteMail({
      orgName: org.name,
      inviterName,
      role: invite.role,
      token: invite.token,
      expiresAt: invite.expiresAt,
      frontendUrl: this.config.get('env', { infer: true }).frontendUrl,
    });
    try {
      const receipt = await this.mailer.send({
        purpose: 'invite',
        ref: invite.id,
        to: invite.email,
        idempotencyKey: `invite:${invite.id}`,
        ...message,
      });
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
    if (!reachesOrg(principal, org.id)) throw new DomainError(KEY_SCOPED_TO_OTHER_ORG, 403);
    return { org, role: membership.role };
  }

  private requireUnpinned(principal: Principal): void {
    if (isOrgPinned(principal)) throw new DomainError(KEY_SCOPED_TO_OTHER_ORG, 403);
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

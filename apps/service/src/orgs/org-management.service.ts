import { randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { ownAddressSql } from '../accounts/own-address';
import { endCredentialsIn } from '../auth/membership-credentials';
import { DomainError } from '../common/domain-error';
import type { EnvConfig } from '../config/env.config';
import {
  ADMISSION_LOCK_SPACE,
  INVITE_LOCK_SPACE,
  INVITE_ROOT_LOCK_SPACE,
} from '../database/advisory-lock-spaces';
import { isIdShape, newId, now } from '../database/ids';
import { OrgInviteEntity } from '../database/entities/org-invite.entity';
import { UserEntity } from '../database/entities/user.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { ConnectionsService } from '../connections/connections.service';
import {
  OrgMemberEntity,
  OrganizationEntity,
  type AssignableOrgRole,
  type OrgRole,
} from '../database/entities/organization.entity';
import { rawQuery } from '../database/raw-query';
import { EventsService } from '../events/events.service';
import { Mailer } from '../mail/mailer';
import { deliverableAddress } from '../mail/recipient';
import { isUniqueViolation } from '../database/pg-errors';
import { sqlOver } from '../database/sql-port';
import { forgetRecordedValues } from '../environments/recorded-values';
import { insertOrg } from './insert-org';
import {
  admissionRootOf,
  INVITE_EMAILED_EVENT,
  inviteLimit,
  mailCapReached,
  type MailCap,
  rootOfInvite,
} from './invite-mail-budget';
import { isLastOwner, leaveRows, strandedConnections, type LeaveRow } from './leave-rules';
import { lockInvite, lockOrgForDelete, lockOrgForWrite } from './org-row-lock';
import { OrgsService } from './orgs.service';
import { shownEmailSql } from '../accounts/deleted-user';

const INVITE_TTL_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

const noOtherMembers = (): DomainError => new DomainError('The personal organization has no other members');
const memberNotFound = (): DomainError => new DomainError('Member not found', 404);

function memberIn(rows: readonly LeaveRow[], userId: string): LeaveRow {
  const row = rows.find((r) => r.user_id === userId);
  if (!row) throw memberNotFound();
  return row;
}

declare const held: unique symbol;

/** An invite held under its locks, with its org and whether it can be redeemed, judged on the held row: only `claimInvite` makes one. */
export type ClaimedInvite = {
  readonly invite: OrgInviteEntity;
  readonly org: OrganizationEntity;
  readonly [held]: true;
} & ({ readonly redeemable: true } | { readonly redeemable: false });

/** A claimed invite judged redeemable: the only kind `redeemInvite` spends. */
export type RedeemableInvite = Extract<ClaimedInvite, { redeemable: true }>;

/** A new invite, and why a daily cap keeps it from being emailed, or null. */
export interface CreatedInvite {
  invite: OrgInviteEntity;
  capped: string | null;
}

export interface OrgSummary {
  id: string;
  name: string;
  is_personal: boolean;
  role: OrgRole;
}

/** Org administration; owns the invariants (never zero owners, invites are single-use) — role policy is the controller's. */
@Injectable()
export class OrgManagementService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly events: EventsService,
    private readonly connections: ConnectionsService,
    private readonly orgs: OrgsService,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly mailer: Mailer,
  ) {}

  /** The caller's memberships, their own personal org first and the only one marked personal (client contract). */
  async listOrgs(userId: string): Promise<OrgSummary[]> {
    const em = this.dataSource.manager;
    const personal = await this.orgs.personalOrgOf(em, userId);
    const rows = await rawQuery<{ id: string; name: string; role: OrgRole }>(
      em,
      `SELECT o.id, o.name, m.role
         FROM organizations o
         JOIN org_members m ON m.org_id = o.id
        WHERE m.user_id = $1
        ORDER BY o.id = $2 DESC, o.created_at ASC`,
      [userId, personal?.id ?? null],
    );
    return rows.map((r) => ({ id: r.id, name: r.name, is_personal: r.id === personal?.id, role: r.role }));
  }

  async createOrg(actorId: string, name: string): Promise<OrgSummary> {
    return this.dataSource.transaction(async (em) => {
      const org = await insertOrg(em, { name, isPersonal: false, ownerId: actorId });
      await this.events.emit(em, {
        orgId: org.id,
        actorUserId: actorId,
        type: 'org.created',
        subjectType: 'organization',
        subjectId: org.id,
        payload: { name },
      });
      return { id: org.id, name: org.name, is_personal: false, role: 'owner' as const };
    });
  }

  async renameOrg(
    org: OrganizationEntity,
    actorId: string,
    actorRole: OrgRole,
    name: string,
  ): Promise<OrgSummary> {
    if (org.isPersonal) throw new DomainError('The personal organization cannot be renamed');
    return this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, org.id);
      const previous = org.name;
      await em.update(OrganizationEntity, { id: org.id }, { name, updatedAt: now() });
      await this.events.emit(em, {
        orgId: org.id,
        actorUserId: actorId,
        type: 'org.renamed',
        subjectType: 'organization',
        subjectId: org.id,
        payload: { name, previous_name: previous },
      });
      return { id: org.id, name, is_personal: org.isPersonal, role: actorRole };
    });
  }

  /** Delete a non-personal org; refuses while workflows remain, deletes its cluster connections and revokes their Composio accounts, memberships/invites/keys cascade. */
  async deleteOrg(org: OrganizationEntity, actorId: string): Promise<void> {
    if (org.isPersonal) throw new DomainError('The personal organization cannot be deleted');
    const clusters = await this.dataSource.transaction(async (em) => {
      const connections = await lockOrgForDelete(em, org.id, () => this.refuseWhileWorkflows(em, org.id));
      const removal = await this.connections.deleteLocked(em, connections);
      await forgetRecordedValues(em, org.id);
      await this.events.emit(em, {
        orgId: org.id,
        actorUserId: actorId,
        type: 'org.deleted',
        subjectType: 'organization',
        subjectId: org.id,
        payload: { name: org.name },
      });
      await endCredentialsIn(sqlOver(em), org.id, null);
      await em.delete(OrganizationEntity, { id: org.id });
      return removal;
    });
    await clusters.afterCommit();
  }

  private async refuseWhileWorkflows(em: EntityManager, orgId: string): Promise<void> {
    // They'd be orphaned via the SET-NULL FK.
    const workflows = await em.count(WorkflowEntity, { where: { orgId } });
    if (workflows > 0) {
      throw new DomainError(
        `This organization still has ${workflows} workflow${workflows === 1 ? '' : 's'} — move or delete them before deleting the organization.`,
        409,
      );
    }
  }

  async listMembers(orgId: string): Promise<Array<Record<string, unknown>>> {
    const rows = await rawQuery<{
      user_id: string;
      email: string;
      name: string;
      role: OrgRole;
      joined_at: Date | null;
    }>(
      this.dataSource.manager,
      `SELECT m.user_id, ${shownEmailSql('u')} AS email, u.name, m.role, m.created_at AS joined_at
         FROM org_members m
         JOIN users u ON u.id = m.user_id
        WHERE m.org_id = $1
        ORDER BY m.created_at ASC`,
      [orgId],
    );
    return rows.map((r) => ({
      user_id: r.user_id,
      email: r.email,
      name: r.name,
      role: r.role,
      joined_at: r.joined_at ? new Date(r.joined_at).toISOString() : null,
    }));
  }

  async changeRole(
    org: OrganizationEntity,
    actorId: string,
    targetUserId: string,
    role: AssignableOrgRole,
  ): Promise<Record<string, unknown>> {
    if (org.isPersonal) throw noOtherMembers();
    const orgId = org.id;
    return this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      const rows = await this.lockMembers(em, orgId, [targetUserId]);
      const target = memberIn(rows, targetUserId);
      if (target.role === 'owner' && role !== 'owner' && isLastOwner(rows, targetUserId)) {
        throw new DomainError('Cannot demote the last owner');
      }
      // Env steps run AS the connection owner, so demoting a member who still holds one strands them.
      if (role === 'member' && target.role !== 'member') {
        const strandCount = await strandedConnections(sqlOver(em), orgId, targetUserId);
        if (strandCount > 0) {
          throw new DomainError(
            `This member owns ${strandCount} connection(s) that the organization's environments rely on — reconnect them as another owner/admin, reassign the slot, or remove them, before demoting to member.`,
            409,
          );
        }
      }
      const previous = target.role;
      await em.update(OrgMemberEntity, { orgId, userId: targetUserId }, { role });
      if (previous !== role) {
        await this.events.emit(em, {
          orgId,
          actorUserId: actorId,
          type: 'org.member_role_changed',
          subjectType: 'org_member',
          subjectId: targetUserId,
          payload: { user_id: targetUserId, role, previous_role: previous },
        });
      }
      return { user_id: targetUserId, role };
    });
  }

  /** Hands ownership over: target → owner, actor → admin in one transaction, so the org never has no owner. */
  async transferOwnership(
    org: OrganizationEntity,
    actorId: string,
    targetUserId: string,
  ): Promise<OrgSummary> {
    if (org.isPersonal) throw noOtherMembers();
    if (actorId === targetUserId) throw new DomainError('You are already the owner');
    return this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, org.id);
      const rows = await this.lockMembers(em, org.id, [actorId, targetUserId]);
      const actor = memberIn(rows, actorId);
      memberIn(rows, targetUserId);
      if (actor.role !== 'owner') throw new DomainError('Only an owner can transfer ownership', 403);

      // Promote first (org now has 2 owners), then demote self — never zero owners.
      await em.update(OrgMemberEntity, { orgId: org.id, userId: targetUserId }, { role: 'owner' });
      await em.update(OrgMemberEntity, { orgId: org.id, userId: actorId }, { role: 'admin' });
      await this.events.emit(em, {
        orgId: org.id,
        actorUserId: actorId,
        type: 'org.ownership_transferred',
        subjectType: 'org_member',
        subjectId: targetUserId,
        payload: { new_owner: targetUserId, previous_owner: actorId },
      });
      return { id: org.id, name: org.name, is_personal: org.isPersonal, role: 'admin' as const };
    });
  }

  /** `isSelf` = leave (any role may, except the last owner); otherwise a removal by owner/admin. */
  async removeMember(org: OrganizationEntity, actorId: string, targetUserId: string): Promise<void> {
    if (org.isPersonal) throw noOtherMembers();
    const orgId = org.id;
    const isSelf = actorId === targetUserId;
    await this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      const rows = await this.lockMembers(em, orgId, [targetUserId]);
      const target = memberIn(rows, targetUserId);
      if (!isSelf && target.role === 'owner') {
        if (rows.find((row) => row.user_id === actorId)?.role !== 'owner') {
          throw new DomainError('Only an owner can remove an owner', 403);
        }
      }
      if (target.role === 'owner' && isLastOwner(rows, targetUserId)) {
        throw new DomainError(
          isSelf ? 'The last owner cannot leave the organization' : 'Cannot remove the last owner',
        );
      }
      // Env steps run AS the connection owner: leaving with one intact would run the org on an ex-member's grant.
      const strandCount = await strandedConnections(sqlOver(em), orgId, targetUserId);
      if (strandCount > 0) {
        throw new DomainError(
          isSelf
            ? `You own ${strandCount} connection(s) that this organization's environments rely on — reconnect them as another owner/admin, reassign the slot, or remove them, before leaving.`
            : `This member owns ${strandCount} connection(s) that the organization's environments rely on — reconnect them as another owner/admin, reassign the slot, or remove them, before removing the member.`,
          409,
        );
      }
      await endCredentialsIn(sqlOver(em), orgId, targetUserId);
      await em.delete(OrgMemberEntity, { orgId, userId: targetUserId });
      await this.events.emit(em, {
        orgId,
        actorUserId: actorId,
        type: isSelf ? 'org.member_left' : 'org.member_removed',
        subjectType: 'org_member',
        subjectId: targetUserId,
        payload: { user_id: targetUserId, role: target.role },
      });
    });
  }

  /** Pending (unaccepted, unexpired) invites; an owner invite's link is shown only to an owner. */
  async listInvites(orgId: string, viewerRole: OrgRole): Promise<Array<Record<string, unknown>>> {
    const invites = await this.dataSource
      .createQueryBuilder(OrgInviteEntity, 'i')
      .where('i.org_id = :orgId', { orgId })
      .andWhere('i.accepted_at IS NULL')
      .andWhere('i.expires_at > now()')
      .orderBy('i.created_at', 'ASC')
      .getMany();
    return invites.map((i) => ({
      id: i.id,
      // The link stays re-copyable whether or not it was emailed — except an owner invite's, to an admin.
      token: i.role === 'owner' && viewerRole !== 'owner' ? null : i.token,
      email: i.email,
      role: i.role,
      created_at: i.createdAt?.toISOString() ?? null,
      expires_at: i.expiresAt.toISOString(),
    }));
  }

  /** Makes an invite and, when the instance sends mail, decides under its org's and its admission root's locks whether it may be emailed, recording each email it grants; where `limited` (OPEN_SIGNUP) holds, every invite is charged as it is made, and one past the budget is refused with `invite_limit`. */
  async createInvite(
    org: OrganizationEntity,
    actorId: string,
    emailRaw: string,
    role: AssignableOrgRole,
    mailable: boolean,
    limited = false,
  ): Promise<CreatedInvite> {
    if (org.isPersonal) throw noOtherMembers();
    const email = deliverableAddress(emailRaw);
    return this.dataSource.transaction(async (em) => {
      const root = await admissionRootOf(em, actorId);
      await lockOrgForWrite(em, org.id);
      await em.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [INVITE_LOCK_SPACE, org.id]);
      await em.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [INVITE_ROOT_LOCK_SPACE, root]);
      const pending = await em
        .createQueryBuilder(OrgInviteEntity, 'i')
        .where('i.org_id = :orgId', { orgId: org.id })
        .andWhere('LOWER(i.email) = :email', { email })
        .andWhere('i.accepted_at IS NULL')
        .andWhere('i.expires_at > now()')
        .getOne();
      if (pending) throw new DomainError('An invite for this email is already pending', 409);
      const charged = mailable || limited;
      const capped = charged ? await mailCapReached(em, org.id, root) : null;
      if (capped && limited) throw inviteLimit(capped);

      const invite = em.create(OrgInviteEntity, {
        id: newId(),
        orgId: org.id,
        email,
        role,
        // 48 hex chars of CSPRNG output, so no link can be guessed.
        token: randomBytes(24).toString('hex'),
        createdBy: actorId,
        createdAt: now(),
        expiresAt: new Date(Date.now() + INVITE_TTL_DAYS * DAY_MS),
        acceptedBy: null,
        acceptedAt: null,
      });
      await em.insert(OrgInviteEntity, invite);
      await this.events.emit(em, {
        orgId: org.id,
        actorUserId: actorId,
        type: 'org.member_invited',
        subjectType: 'org_invite',
        subjectId: invite.id,
        payload: { email, role, admission_root: root },
      });
      if (charged && !capped) {
        await this.events.emit(em, {
          orgId: null,
          actorUserId: actorId,
          type: INVITE_EMAILED_EVENT,
          subjectType: 'org_invite',
          subjectId: invite.id,
          payload: { org_id: org.id, admission_root: root },
        });
      }
      return { invite, capped: capped?.reason ?? null };
    });
  }

  /** The admission root an account signed up by `claimed` shares its daily invite emails with. */
  inviteChainRoot(em: EntityManager, claimed: RedeemableInvite): Promise<string | null> {
    return rootOfInvite(em, claimed.invite);
  }

  /** Grants the first email `claimed` causes, unless it already had one, against its org's and `root`'s daily invite emails under their invite locks, so an invite that was never emailed takes its place when a sign-up through it is first emailed: the spent budget refusing it, or null once it has its email. */
  async grantInviteMail(
    em: EntityManager,
    { invite }: RedeemableInvite,
    root: string | null,
  ): Promise<MailCap | null> {
    await em.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [INVITE_LOCK_SPACE, invite.orgId]);
    if (root)
      await em.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [INVITE_ROOT_LOCK_SPACE, root]);
    const granted = await rawQuery(em, `SELECT 1 FROM domain_events WHERE type = $1 AND subject_id = $2`, [
      INVITE_EMAILED_EVENT,
      invite.id,
    ]);
    if (granted.length > 0) return null;
    const capped = await mailCapReached(em, invite.orgId, root);
    if (capped) return capped;
    await this.events.emit(em, {
      orgId: null,
      actorType: 'system',
      type: INVITE_EMAILED_EVENT,
      subjectType: 'org_invite',
      subjectId: invite.id,
      payload: { org_id: invite.orgId, admission_root: root },
    });
    return null;
  }

  async revokeInvite(orgId: string, actorId: string, inviteId: string): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      const invite = isIdShape(inviteId) ? await lockInvite(em, { id: inviteId, orgId }) : null;
      if (!invite || invite.acceptedAt) throw new DomainError('Invite not found', 404);
      await em.delete(OrgInviteEntity, { id: invite.id });
      await this.events.emit(em, {
        orgId,
        actorUserId: actorId,
        type: 'org.invite_revoked',
        subjectType: 'org_invite',
        subjectId: invite.id,
        payload: { email: invite.email, role: invite.role },
      });
    });
  }

  /** Whether an invite can still be redeemed: unused, unexpired, into an org that is not personal (constitution row 22), and an owner invite only while its creator is an owner. */
  private async isRedeemable(
    em: EntityManager,
    invite: OrgInviteEntity,
    org: OrganizationEntity,
  ): Promise<boolean> {
    if (org.isPersonal || invite.acceptedAt || invite.expiresAt.getTime() <= Date.now()) return false;
    if (invite.role !== 'owner') return true;
    const creator = invite.createdBy
      ? await em.findOne(OrgMemberEntity, { where: { orgId: invite.orgId, userId: invite.createdBy } })
      : null;
    return creator?.role === 'owner';
  }

  /** Peek an invite's org + role WITHOUT consuming it; same indistinguishable 404s as accept. */
  async previewInvite(token: string): Promise<{ org_id: string; org_name: string; role: OrgRole }> {
    const em = this.dataSource.manager;
    const invite = await em.findOne(OrgInviteEntity, { where: { token } });
    const org = invite ? await em.findOne(OrganizationEntity, { where: { id: invite.orgId } }) : null;
    if (!invite || !org || !(await this.isRedeemable(em, invite, org))) {
      throw new DomainError('Invite not found or expired', 404);
    }
    // No invitee email: whoever holds the link must not learn who it was addressed to.
    return { org_id: org.id, org_name: org.name, role: invite.role };
  }

  /** The org the invite `token` names, spent or not, for `userId` who is a member of it; anyone else gets {@link previewInvite}'s 404, so it tells nobody who is one. */
  async memberThroughInvite(userId: string, token: string): Promise<{ org_id: string; name: string }> {
    const em = this.dataSource.manager;
    const invite = await em.findOne(OrgInviteEntity, { where: { token } });
    const org = invite && (await em.findOne(OrganizationEntity, { where: { id: invite.orgId } }));
    const member =
      org && !org.isPersonal && (await em.findOne(OrgMemberEntity, { where: { orgId: org.id, userId } }));
    if (!member) throw new DomainError('Invite not found or expired', 404);
    return { org_id: org.id, name: org.name };
  }

  /** The account the invite was sent to joins with the invited role; already-a-member is a no-op. */
  async acceptInvite(userId: string, token: string): Promise<{ org_id: string; name: string }> {
    const joined = await this.joinByInvite(userId, token);
    if (!joined) throw new DomainError('Invite not found or expired', 404);
    return joined;
  }

  /** {@link acceptInvite} in a transaction of its own, under the admission lock every confirmation of an address takes first (constitution row 20), answering null for a token that can no longer be redeemed. */
  async joinByInvite(userId: string, token: string): Promise<{ org_id: string; name: string } | null> {
    try {
      return await this.dataSource.transaction(async (em) => {
        await em.query('SELECT pg_advisory_xact_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
        return this.acceptInviteWith(em, userId, token);
      });
    } catch (err) {
      // Double-submit race: the membership unique constraint makes the loser idempotent.
      if (isUniqueViolation(err)) {
        const invite = await this.dataSource.manager.findOne(OrgInviteEntity, { where: { token } });
        const org = invite
          ? await this.dataSource.manager.findOne(OrganizationEntity, { where: { id: invite.orgId } })
          : null;
        if (org) return { org_id: org.id, name: org.name };
      }
      throw err;
    }
  }

  /** {@link acceptInvite} inside the caller's transaction, so joining commits with what the caller writes beside it; null for a token that can no longer be redeemed. */
  async acceptInviteWith(
    em: EntityManager,
    userId: string,
    token: string,
  ): Promise<{ org_id: string; name: string } | null> {
    const spent = new DomainError('Invite not found or expired', 404);
    let claimed: ClaimedInvite;
    try {
      claimed = await this.claimInvite(em, token, spent);
    } catch (err) {
      if (err === spent) return null;
      throw err;
    }
    const { invite, org } = claimed;

    const existing = await em.findOne(OrgMemberEntity, { where: { orgId: org.id, userId } });
    if (existing) return { org_id: org.id, name: org.name };

    if (!claimed.redeemable) return null;
    await this.assertInvitee(em, userId, invite);
    return this.redeemInvite(em, userId, claimed);
  }

  /** Holds the invite `token` names for an accept or a registration against it: its org row FOR KEY SHARE, then the invite FOR UPDATE (constitution row 20); throws `refused` once either is gone. */
  async claimInvite(em: EntityManager, token: string, refused: DomainError): Promise<ClaimedInvite> {
    const sought = await em.findOne(OrgInviteEntity, { where: { token } });
    if (!sought) throw refused;
    await lockOrgForWrite(em, sought.orgId, refused);
    const invite = await lockInvite(em, { id: sought.id });
    if (!invite) throw refused;
    const org = await em.findOneByOrFail(OrganizationEntity, { id: invite.orgId });
    return { invite, org, redeemable: await this.isRedeemable(em, invite, org) } as ClaimedInvite;
  }

  /** Spends a claimed, redeemable invite on `userId`, who joins its org with its role, its event marking a joiner holding the address only vouched (constitution row 29): the one write every accept of an invite makes. */
  async redeemInvite(
    em: EntityManager,
    userId: string,
    { invite, org }: RedeemableInvite,
  ): Promise<{ org_id: string; name: string }> {
    const { emailVouched } = await em.findOneByOrFail(UserEntity, { id: userId });
    await em.insert(OrgMemberEntity, {
      id: newId(),
      orgId: org.id,
      userId,
      role: invite.role,
      createdAt: now(),
    });
    await em.update(OrgInviteEntity, { id: invite.id }, { acceptedBy: userId, acceptedAt: now() });
    await this.events.emit(em, {
      orgId: org.id,
      actorUserId: userId,
      type: 'org.member_joined',
      subjectType: 'org_member',
      subjectId: userId,
      payload: { role: invite.role, invite_id: invite.id, ...(emailVouched ? { vouched: true } : {}) },
    });
    return { org_id: org.id, name: org.name };
  }

  /** An invite admits only the account at the address it was sent to, and only while it holds that address confirmed, or holds it vouched while the instance sends no mail and the address is its own (constitution row 20); asked under the admission lock. */
  private async assertInvitee(em: EntityManager, userId: string, invite: OrgInviteEntity): Promise<void> {
    const user = await em.findOneByOrFail(UserEntity, { id: userId });
    if (user.email.trim().toLowerCase() !== invite.email.trim().toLowerCase()) {
      throw new DomainError(
        `This invite was sent to a different email address than ${user.email}. Ask whoever invited you to invite that address, or sign in with the account the invite was sent to.`,
        403,
        { code: 'invite_email_mismatch' },
      );
    }
    if (user.emailVerified) return;
    if (!user.emailVouched) {
      throw new DomainError(
        `Your identity provider did not confirm ${user.email} (the email_verified claim), so this invite cannot be matched to you.`,
        403,
        { code: 'invite_email_unverified' },
      );
    }
    if (!this.mailer.delivers && (await this.ownsAddress(em, userId))) return;
    throw new DomainError(
      this.mailer.delivers
        ? 'Confirm your email address to accept this invite: in Settings → Profile, choose Confirm.'
        : "This account's email address isn't confirmed, and this Sarati can't send the code that confirms it, so it can't accept this invite. Ask whoever runs this Sarati for help.",
      403,
      { code: 'invite_needs_confirmed_email', email_delivery: this.mailer.delivers },
    );
  }

  private async ownsAddress(em: EntityManager, userId: string): Promise<boolean> {
    const [row] = await rawQuery<{ owns: boolean }>(
      em,
      `SELECT ${ownAddressSql('u', '$2')} AS owns FROM users u WHERE u.id = $1`,
      [userId, this.config.get('env', { infer: true }).openSignup],
    );
    return row?.owns === true;
  }

  async orgById(orgId: string): Promise<OrganizationEntity> {
    const org = isIdShape(orgId)
      ? await this.dataSource.manager.findOne(OrganizationEntity, { where: { id: orgId } })
      : null;
    if (!org) throw new DomainError('Organization not found', 404);
    return org;
  }

  async membershipOf(orgId: string, userId: string): Promise<OrgMemberEntity | null> {
    return this.dataSource.manager.findOne(OrgMemberEntity, { where: { orgId, userId } });
  }

  private async lockMembers(em: EntityManager, orgId: string, userIds: string[]): Promise<LeaveRow[]> {
    if (!userIds.every(isIdShape)) throw memberNotFound();
    return leaveRows(sqlOver(em), orgId, userIds);
  }
}

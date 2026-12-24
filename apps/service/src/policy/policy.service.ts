import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { ORG_ROLES, OrgMemberEntity, type OrgRole } from '../database/entities/organization.entity';
import { isTeamKey, reachesOrg, type Principal } from '../auth/principal';

/** `propose` is what of `write` waits for a person before it counts: a commit to a branch, a branch, a review, a comment, a draft. */
export type PolicyAction = 'read' | 'propose' | 'write' | 'deploy' | 'merge' | 'manage';

/** All a key or agent of a team workspace may do, as far as its person's role goes. */
const TEAM_KEY_ALLOWS: ReadonlySet<PolicyAction> = new Set(['read', 'propose']);

export interface PolicySubject {
  orgId?: string | null;
  /** The workflow's creator, which decides access only to a workflow in no workspace. */
  ownerUserId?: string | null;
}

const ROLE_ALLOWS: Record<OrgRole, ReadonlySet<PolicyAction>> = {
  owner: new Set(['read', 'propose', 'write', 'deploy', 'merge', 'manage']),
  admin: new Set(['read', 'propose', 'write', 'deploy', 'merge', 'manage']),
  // 'member' gets everything workflow-related; org administration stays owner/admin-only.
  member: new Set(['read', 'propose', 'write', 'deploy', 'merge']),
  editor: new Set(['read', 'propose', 'write', 'deploy', 'merge']),
  viewer: new Set(['read']),
};

/** The roles whose members may take `action` in their workspace, for a query that asks it of many at once. */
export function rolesThatMay(action: PolicyAction): OrgRole[] {
  return ORG_ROLES.filter((role) => ROLE_ALLOWS[role].has(action));
}

/** The single authorization point: routes ask `can(...)` — never compare user ids inline. */
@Injectable()
export class PolicyService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async can(principal: Principal, action: PolicyAction, subject: PolicySubject): Promise<boolean> {
    if (!reachesOrg(principal, subject.orgId ?? null)) return false;
    if (isTeamKey(principal) && !TEAM_KEY_ALLOWS.has(action)) return false;
    return this.personCan(principal.user.id, action, subject);
  }

  /** What {@link can} answers for the account `userId` signed in, asked where no request carries a principal. */
  async personCan(userId: string, action: PolicyAction, subject: PolicySubject): Promise<boolean> {
    if (subject.orgId) {
      const member = await this.dataSource.manager.findOne(OrgMemberEntity, {
        where: { orgId: subject.orgId, userId },
      });
      return member !== null && ROLE_ALLOWS[member.role]?.has(action) === true;
    }

    // Org-less rows only: once a subject has an org, membership decides, so leaving the org ends access.
    if (subject.ownerUserId) return subject.ownerUserId === userId;
    return false;
  }

  /** The orgs this principal may act in at all: its current memberships, narrowed to a key's pin. */
  async reachableOrgIds(principal: Principal): Promise<string[]> {
    const memberships = await this.dataSource.manager.find(OrgMemberEntity, {
      where: { userId: principal.user.id },
      select: { orgId: true },
    });
    return memberships.map((m) => m.orgId).filter((orgId) => reachesOrg(principal, orgId));
  }
}

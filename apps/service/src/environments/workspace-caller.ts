import type { Request } from 'express';

import { requirePrincipal, type Principal } from '../auth/principal';
import { DomainError } from '../common/domain-error';
import type { OrgRole } from '../database/entities/organization.entity';

/** Who asks, and in which workspace. */
export interface WorkspaceCaller {
  orgId: string;
  principal: Principal;
}

/** The caller in their active workspace, whose membership the guard has checked (X-Org-Id 403s non-members); `what` names what they ask for. */
export function workspaceMember(req: Request, what: 'environments' | 'variables'): WorkspaceCaller {
  const principal = requirePrincipal(req);
  if (!principal.activeOrgId) {
    const subject = what === 'environments' ? 'Environments' : 'Variables';
    throw new DomainError(`${subject} need a workspace — no active organization resolved`, 400);
  }
  return { orgId: principal.activeOrgId, principal };
}

/** {@link workspaceMember}, refused unless they are its owner or an admin (a personal org's owner is the user). */
export function workspaceManager(req: Request, what: 'environments' | 'variables'): WorkspaceCaller {
  const caller = workspaceMember(req, what);
  assertManages(requirePrincipal(req).activeOrgRole, what);
  return caller;
}

/** Refuses (403) a role that manages none of the workspace's `what`. */
export function assertManages(role: OrgRole | null, what: 'environments' | 'variables'): void {
  if (role !== 'owner' && role !== 'admin') {
    throw new DomainError(`Only owners and admins can manage ${what}`, 403);
  }
}

import type { Request } from 'express';

import { requirePrincipal, type Principal } from '../auth/principal';
import { DomainError } from '../common/domain-error';

/** Who asks, and in which workspace. */
export interface WorkspaceCaller {
  orgId: string;
  userId: string;
  kind: Principal['kind'];
}

/** The caller in their active workspace, whose membership the guard has checked (X-Org-Id 403s non-members); `what` names what they ask for. */
export function workspaceMember(req: Request, what: 'environments' | 'variables'): WorkspaceCaller {
  const principal = requirePrincipal(req);
  if (!principal.activeOrgId) {
    const subject = what === 'environments' ? 'Environments' : 'Variables';
    throw new DomainError(`${subject} need a workspace — no active organization resolved`, 400);
  }
  return { orgId: principal.activeOrgId, userId: principal.user.id, kind: principal.kind };
}

/** {@link workspaceMember}, refused unless they are its owner or an admin (a personal org's owner is the user). */
export function workspaceManager(req: Request, what: 'environments' | 'variables'): WorkspaceCaller {
  const caller = workspaceMember(req, what);
  const role = requirePrincipal(req).activeOrgRole;
  if (role !== 'owner' && role !== 'admin') {
    throw new DomainError(`Only owners and admins can manage ${what}`, 403);
  }
  return caller;
}

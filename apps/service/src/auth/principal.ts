import { ForbiddenException } from '@nestjs/common';

import type { OrgRole } from '../database/entities/organization.entity';
import type { UserEntity } from '../database/entities/user.entity';
import { scopeSatisfied, type ApiScope, type KeyHolder } from './scopes';

/** The authenticated caller; `activeOrgId` is the request's tenancy context (guard-validated X-Org-Id → personal org). */
type PrincipalBase = {
  user: UserEntity;
  activeOrgId: string | null;
  activeOrgRole: OrgRole | null;
};

/** A signed-in human — full authority; `signedInAt` is when they signed in or re-verified, null when nothing says; `sessionId` is their session's row, null under MOCK_AUTH. */
export type UserPrincipal = PrincipalBase & {
  kind: 'user';
  signedInAt: Date | null;
  sessionId: string | null;
};

/** A bearer credential (CI, script, MCP agent): same identity as its owner, less authority. `scopes: null` = legacy key. */
export type ApiKeyPrincipal = PrincipalBase & {
  kind: 'api_key';
  /** The key's own id, or that of the agent's connection. */
  id: string;
  /** What its person called the key, or the agent itself; null for an agent that gave no name. */
  name: string | null;
  /** An agent's client id; null for a key. */
  clientId: string | null;
  scopes: string[] | null;
  /** The one org the key acts in (constitution row 24). */
  keyOrgId: string;
  /** Whether that org is its person's personal workspace; anywhere else it may only propose. */
  personal: boolean;
  holder: KeyHolder;
};

export type Principal = UserPrincipal | ApiKeyPrincipal;

/** Whether this is a key or agent of a team workspace, which may only propose. */
export function isTeamKey(principal: Principal | undefined): boolean {
  return principal?.kind === 'api_key' && !principal.personal;
}

/** What records of a key's or an agent's doings call it: `runtime_runs.started_by_kind`, `domain_events.actor_type`. */
export function recordedKindOf({ holder }: ApiKeyPrincipal): 'api_key' | 'agent' {
  return holder === 'agent' ? 'agent' : 'api_key';
}

/** The refusal when a key issued for one org is used against another. */
export const KEY_SCOPED_TO_OTHER_ORG = 'This API key is scoped to a different organization';

/** The refusal when an agent, approved in its holder's personal workspace, is used against another org. */
export const AGENT_SCOPED_TO_OTHER_ORG = 'This assistant acts only in your personal workspace';

/** The refusal when an agent, let into a shared workspace, is used against another org. */
export const TEAM_AGENT_SCOPED_TO_OTHER_ORG = 'This assistant acts only in the workspace it was approved for';

/** The refusal for a principal held to one org that asks for another, worded for what holds it. */
export function scopedToOtherOrg(principal: Principal): string {
  if (principal.kind !== 'api_key' || principal.holder !== 'agent') return KEY_SCOPED_TO_OTHER_ORG;
  return isTeamKey(principal) ? TEAM_AGENT_SCOPED_TO_OTHER_ORG : AGENT_SCOPED_TO_OTHER_ORG;
}

/** Whether the principal may act in this org at all: a key acts only in the one org it is issued for (constitution row 24). */
export function reachesOrg(principal: Principal, orgId: string | null): boolean {
  return principal.kind !== 'api_key' || principal.keyOrgId === orgId;
}

/** Whether the principal is held to one org, as every key is: it reaches nothing outside it, so it never creates or joins another. */
export function isOrgPinned(principal: Principal): boolean {
  return !reachesOrg(principal, null);
}

/** The person signed in, who alone is told what is only theirs; null for a key or an agent. */
export function signedIn(principal: Principal): string | null {
  return principal.kind === 'user' ? principal.user.id : null;
}

/** The scopes to hold this principal to; a session is not scope-limited, so it holds them all. */
export function principalScopes(principal: Principal): string[] | null {
  return principal.kind === 'api_key' ? principal.scopes : null;
}

/** Refuse a key that lacks `scope` on top of its route's own, naming it; a session holds every scope. */
export function requireScopeToo(principal: Principal, scope: ApiScope): void {
  if (!scopeSatisfied(principalScopes(principal), scope)) {
    throw new ForbiddenException({ detail: `This API key is missing the "${scope}" scope.` });
  }
}

export const REQUEST_PRINCIPAL = Symbol('REQUEST_PRINCIPAL');

export function principalOf(req: unknown): Principal | undefined {
  return (req as Record<symbol, Principal | undefined>)[REQUEST_PRINCIPAL];
}

/** The principal on a guarded request. Absence means the route escaped `AuthGuard` — a wiring bug, not a 401. */
export function requirePrincipal(req: unknown): Principal {
  const principal = principalOf(req);
  if (!principal) throw new Error('principal missing after guard');
  return principal;
}

export function attachPrincipal(req: unknown, principal: Principal): void {
  (req as Record<symbol, Principal>)[REQUEST_PRINCIPAL] = principal;
}

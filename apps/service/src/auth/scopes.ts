import { DomainError } from '../common/domain-error';

/** API-key capability scopes. Sessions are not scope-limited; keys are. */
export const API_SCOPES = [
  'workflow:read',
  'workflow:write',
  'workflow:deploy',
  // Separate grants, so a key can dry-run without ever being able to fire for real.
  'run:dry',
  'run:execute',
  // Calling a PUBLISHED workflow as a tool. Deliberately separate: a key holding only
  // this can invoke your live automations and read nothing about how they are built.
  'workflow:invoke',
  'connection:read',
  'connection:write',
  // A dry run that reads from its person's accounts. Only in a team workspace, where one without it leaves them alone.
  'connection:use',
  'org:manage',
  'key:manage',
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

const ALL = new Set<string>(API_SCOPES);

/** Never grantable: a key that mints keys can mint an unscoped one. */
export const NON_GRANTABLE_SCOPE: ApiScope = 'key:manage';

/** Means something only in a team workspace: a personal key's dry run reads its person's accounts as they do. */
export const TEAM_ONLY_SCOPE: ApiScope = 'connection:use';

export const GRANTABLE_SCOPES: readonly ApiScope[] = API_SCOPES.filter(
  (s) => s !== NON_GRANTABLE_SCOPE && s !== TEAM_ONLY_SCOPE,
);

/** The most a key or agent of a team workspace holds, where it may only propose. */
export const TEAM_SCOPES: readonly ApiScope[] = [
  'workflow:read',
  'workflow:write',
  'run:dry',
  'workflow:invoke',
  'connection:read',
  TEAM_ONLY_SCOPE,
];

/** What of `held` counts in a team workspace, whatever its row says; no list at all counts as nothing. */
export function teamScopesOf(held: readonly string[] | null): string[] {
  return (held ?? []).filter((scope) => TEAM_SCOPES.some((allowed) => allowed === scope));
}

export function isApiScope(value: string): value is ApiScope {
  return ALL.has(value);
}

/** `held === null` is a legacy key: full authority, minus the escalation scope. */
export function scopeSatisfied(held: readonly string[] | null, required: ApiScope): boolean {
  if (required === NON_GRANTABLE_SCOPE) return false;
  if (held === null) return true;
  return held.includes(required);
}

/** What holds a bearer credential that acts as its person: an API key, or an agent they approved. */
export type KeyHolder = 'API key' | 'agent';

/** `scopes` as a new key or agent may be granted them, each once; refused when none is named, one is unknown, or one is `key:manage`. */
export function grantableScopesOf(scopes: readonly string[] | null | undefined, holder: KeyHolder): string[] {
  const requested = scopes && scopes.length > 0 ? [...new Set(scopes)] : null;
  const valid = `Valid scopes: ${GRANTABLE_SCOPES.join(', ')}.`;
  if (!requested) {
    throw new DomainError(
      `Choose what this ${holder === 'API key' ? 'key' : 'agent'} may do — an ${holder} must name its scopes. ${valid}`,
      400,
    );
  }
  const unknown = requested.filter((s) => !isApiScope(s));
  if (unknown.length > 0) throw new DomainError(`Unknown scope(s): ${unknown.join(', ')}. ${valid}`, 400);
  if (requested.includes(NON_GRANTABLE_SCOPE)) {
    throw new DomainError(
      `The "${NON_GRANTABLE_SCOPE}" scope cannot be granted to an ${holder} — a key that issues keys can issue an unscoped one. Manage keys from a signed-in session.`,
      400,
    );
  }
  if (requested.includes(TEAM_ONLY_SCOPE)) {
    throw new DomainError(
      `The "${TEAM_ONLY_SCOPE}" scope is only for a team workspace — in your personal one, "run:dry" already reads from your accounts.`,
      400,
    );
  }
  return requested;
}

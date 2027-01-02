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
export const TEAM_ONLY_SCOPE = 'connection:use' satisfies ApiScope;

export const GRANTABLE_SCOPES: readonly ApiScope[] = API_SCOPES.filter(
  (s) => s !== NON_GRANTABLE_SCOPE && s !== TEAM_ONLY_SCOPE,
);

/** All a key or agent of a team workspace may hold, where it may only propose: the names its row stores, each with the scope it stands for. No release before migration 080 knows one, so going back to it opens nothing to them. */
export const TEAM_SCOPES = {
  'workflow:view': 'workflow:read',
  'workflow:propose': 'workflow:write',
  'workflow:call': 'workflow:invoke',
  'run:preview': 'run:dry',
  'connection:list': 'connection:read',
  [TEAM_ONLY_SCOPE]: TEAM_ONLY_SCOPE,
} as const satisfies Record<string, ApiScope>;

/** The scopes `held`, a team workspace key's or agent's stored names, stands for; any other name counts as nothing, and so does no list at all. */
export function teamScopesOf(held: readonly string[] | null): ApiScope[] {
  return Object.entries(TEAM_SCOPES).flatMap(([name, scope]) => (held?.includes(name) ? [scope] : []));
}

/** The names in `held` that count in a team workspace, for a person to read. */
export function teamNamesOf(held: readonly string[]): string[] {
  return Object.keys(TEAM_SCOPES).filter((name) => held.includes(name));
}

/** `names` as an agent may be let into a team workspace with, each once: refused when none is named, or one is not of `TEAM_SCOPES`. */
export function grantableTeamNamesOf(names: readonly string[]): string[] {
  const requested = [...new Set(names)];
  const others = requested.filter((name) => !Object.hasOwn(TEAM_SCOPES, name));
  const valid = `In a team workspace it may hold: ${Object.keys(TEAM_SCOPES).join(', ')}.`;
  if (others.length > 0)
    throw new DomainError(`Not in a team workspace: ${others.join(', ')}. ${valid}`, 400);
  if (requested.length === 0) throw new DomainError(`Choose what this assistant may do there. ${valid}`, 400);
  return requested;
}

/** The name a team workspace's key or agent holds `scope` by, for a refusal to name. */
export function teamNameOf(scope: ApiScope): string {
  return Object.entries(TEAM_SCOPES).find(([, stands]) => stands === scope)?.[0] ?? scope;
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
  const forTeams = requested.filter((s) => Object.hasOwn(TEAM_SCOPES, s));
  if (forTeams.length > 0) {
    throw new DomainError(`Only for a team workspace: ${forTeams.join(', ')}. ${valid}`, 400);
  }
  const unknown = requested.filter((s) => !isApiScope(s));
  if (unknown.length > 0) throw new DomainError(`Unknown scope(s): ${unknown.join(', ')}. ${valid}`, 400);
  if (requested.includes(NON_GRANTABLE_SCOPE)) {
    throw new DomainError(
      `The "${NON_GRANTABLE_SCOPE}" scope cannot be granted to an ${holder} — a key that issues keys can issue an unscoped one. Manage keys from a signed-in session.`,
      400,
    );
  }
  return requested;
}

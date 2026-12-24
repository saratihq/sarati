import { isOrgPinned, isTeamKey, principalScopes, recordedKindOf, type Principal } from '../auth/principal';
import { scopeSatisfied, TEAM_ONLY_SCOPE } from '../auth/scopes';
import { DomainError } from '../common/domain-error';
import type { RunSource, RuntimeRunEntity } from '../database/entities/runtime-run.entity';
import type { DryRun } from '../runtime/dry-run';
import type { RunStarter } from '../runtime/run-recorder.service';
import type { PolicyService } from '../policy/policy.service';
import { notByAKey } from './run-history';

/** What a run this caller starts is recorded as started by. */
export function starterOf(principal: Principal): RunStarter {
  return principal.kind === 'user'
    ? { kind: 'person', id: principal.user.id }
    : { kind: recordedKindOf(principal), id: principal.id };
}

/** The dry run this caller asks for, or false: it may use its person's accounts, unless a key or agent of a team workspace lacks the permission. */
export function dryRunFor(principal: Principal, asked: boolean | undefined): DryRun {
  if (!asked) return false;
  return {
    readsAccounts: !isTeamKey(principal) || scopeSatisfied(principalScopes(principal), TEAM_ONLY_SCOPE),
  };
}

/** A key or agent of a team workspace among the runs its person's keys and agents started: which it sees more of than how they ended. */
export interface TeamKeyReach {
  /** Its own id: it sees what it started. */
  id: string;
  /** May use its person's accounts, so sees every dry run of theirs. */
  usesAccounts: boolean;
}

/** How far a caller may reach into run history: always their own runs, org-wide only for an interactive session. */
export interface RunAccess {
  /** The runs' owner id (`runtime_runs.user_id`). */
  userId: string;
  /** The request's active org: its X-Org-Id or key pin, else the caller's personal org; null only for an account with none. */
  activeOrgId: string | null;
  /** Whether the caller reaches other members' runs of the active org's workflows. */
  orgWide: boolean;
  /** Orgs whose workflows' runs the caller may reach at all: current memberships, narrowed to a key's pin. */
  orgIds: string[];
  /** A key pinned to one org reaches no run of a workflow outside it, not even an org-less one. */
  pinned: boolean;
  /** Set for a key or agent of a team workspace, which sees none that a person or a trigger started; null for everyone else. */
  teamKey: TeamKeyReach | null;
}

/**
 * The one place principal kind becomes run reach: a bearer credential (CI, script, MCP agent) sees only
 * its own runs, because org-wide visibility exists for people signed in and consults no policy.
 */
export async function runAccessOf(principal: Principal, policy: PolicyService): Promise<RunAccess> {
  return {
    userId: principal.user.id,
    activeOrgId: principal.activeOrgId,
    orgWide: principal.kind !== 'api_key',
    orgIds: await policy.reachableOrgIds(principal),
    pinned: isOrgPinned(principal),
    teamKey: isTeamKey(principal) ? teamReachOf(principal) : null,
  };
}

function teamReachOf(principal: Principal): TeamKeyReach {
  return {
    id: starterOf(principal).id,
    usesAccounts: scopeSatisfied(principalScopes(principal), TEAM_ONLY_SCOPE),
  };
}

/** Said to a key or agent of a team workspace of every run it isn't shown. */
export const ONLY_THEIR_KEYS_RUNS =
  'Agents in a team workspace see only the runs that your own agents and keys started';

/** Whether a run of the caller's own person is one `access` sees: any, but for a team key only those keys and agents started, and none a real one called, whose answer is a step of its caller's. One it is refused throws. */
export function seesOwnRun(
  access: RunAccess,
  run: Pick<RuntimeRunEntity, 'startedByKind' | 'parentRunId' | 'dryRun'>,
): boolean {
  if (!access.teamKey) return true;
  if (run.startedByKind !== 'api_key' && run.startedByKind !== 'agent') {
    throw new DomainError(ONLY_THEIR_KEYS_RUNS, 403, { code: 'not_your_agents_run' });
  }
  return run.parentRunId === null || run.dryRun;
}

/** Whether a run is within reach: an org's run only through that org; an org-less run follows its workflow, or is its owner's. */
export function reachesRun(access: RunAccess, run: { orgId: string | null; hasWorkflow: boolean }): boolean {
  if (run.orgId !== null) return access.orgIds.includes(run.orgId);
  return run.hasWorkflow ? !access.pinned : true;
}

/** {@link reachesRun} as SQL over `runtime_runs r LEFT JOIN workflows w`, for the given `$n` positions. */
export function runReachSql(orgIdsParam: number, pinnedParam: number): string {
  const org = 'COALESCE(r.org_id, w.org_id)';
  return `(CASE WHEN ${org} IS NOT NULL THEN ${org} = ANY($${orgIdsParam}::uuid[]) WHEN r.workflow_id IS NOT NULL THEN NOT $${pinnedParam}::boolean ELSE true END)`;
}

/** The runs a caller's lists hold, the ones they can open, as SQL over `runtime_runs r LEFT JOIN workflows w`: their own, and signed in every run of a workflow in their active org. A team key's are those {@link seesOwnRun} lets it see. Its `$1`–`$5` are {@link visibleRunParams}. */
export const VISIBLE_RUN_SQL = `(r.user_id = $1 OR w.org_id = $2) AND ${runReachSql(3, 4)}
        AND (NOT $5::boolean OR (NOT (${notByAKey('r')}) AND (r.parent_run_id IS NULL OR r.dry_run)))`;

// A trigger's run belongs to whoever set it up, who didn't start it; a called workflow's to whoever ran its caller.
const STARTED_BY_A_PERSON: readonly RunSource[] = ['manual', 'api', 'mcp', 'review_test'];

/** Beside {@link VISIBLE_RUN_SQL}: only the runs the caller started, not those a trigger of theirs did. */
export const STARTED_BY_CALLER_SQL = `r.user_id = $1 AND r.source IN (${STARTED_BY_A_PERSON.map((s) => `'${s}'`).join(', ')})`;

/** The first five parameters of a query filtered by {@link VISIBLE_RUN_SQL}. */
export function visibleRunParams(access: RunAccess): unknown[] {
  return [
    access.userId,
    access.orgWide ? access.activeOrgId : null,
    access.orgIds,
    access.pinned,
    access.teamKey !== null,
  ];
}

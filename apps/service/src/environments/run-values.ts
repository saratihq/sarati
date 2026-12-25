import type { EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { rawQuery } from '../database/raw-query';
import type { VariableUse, VariableValue } from '../runtime/variable-rules';

/** Where a run takes its values from: an environment of a workspace, or Default when it names none. */
export interface ValuePlace {
  orgId: string | null;
  environment: string | null;
  environmentId: string | null;
}

/** Every variable of a workspace with its value in one place, null where it is not set there. */
export type PlacedValues = ReadonlyMap<string, VariableValue | null>;

/** A variable a step reads where it has no value; `exists` is whether the workspace has one of that name at all. */
export interface MissingVariable extends VariableUse {
  exists: boolean;
}

/** The code of a refusal, or of a warning, for a variable not set where a workflow runs. */
export const VARIABLES_NOT_SET = 'variables_not_set';
const MOST_NAMED = 3;

/** The workspace's variables with their values in `place`; an environment's own only, never Default's instead. */
export async function valuesAt(em: EntityManager, place: ValuePlace): Promise<PlacedValues> {
  if (!place.orgId) return new Map();
  const rows = await rawQuery<{ name: string; value: VariableValue | null }>(
    em,
    `SELECT v.name, CASE WHEN $3::boolean THEN v.default_value ELSE x.value END AS value
       FROM workspace_vars v
       LEFT JOIN workspace_var_values x ON x.org_id = v.org_id AND x.name = v.name AND x.environment_id = $2::uuid
      WHERE v.org_id = $1`,
    [place.orgId, place.environmentId, place.environment === null && place.environmentId === null],
  );
  return new Map(rows.map(({ name, value }) => [name, value]));
}

/** The values `uses` name, out of those a workspace has in `place`; refused when one is not set there. */
export function valuesFor(
  uses: readonly VariableUse[],
  place: ValuePlace,
  held: PlacedValues,
): Record<string, VariableValue> {
  const refusal = missingRefusal(missingOf(uses, held), place);
  if (refusal) throw refusal;
  return Object.fromEntries(uses.map(({ name }) => [name, held.get(name)!]));
}

/** The variables `uses` names that `held` has no value for, each once. */
export function missingOf(uses: readonly VariableUse[], held: PlacedValues): MissingVariable[] {
  const missing = uses.filter(({ name }) => (held.get(name) ?? null) === null);
  const byName = new Map(missing.map((use) => [use.name, { ...use, exists: held.has(use.name) }]));
  return [...byName.values()];
}

/** The refusal of what reads `missing` in `place`; null when nothing is missing. */
export function missingRefusal(missing: readonly MissingVariable[], place: ValuePlace): DomainError | null {
  if (missing.length === 0) return null;
  const unknown = missing.filter(({ exists }) => !exists);
  const unset = missing.filter(({ exists }) => exists);
  const why = [
    ...(unknown.length > 0 ? [`this workspace has no ${named(unknown)}`] : []),
    ...(unset.length > 0 ? [`${place.environment ?? 'Default'} has no value for the ${named(unset)}`] : []),
  ];
  return new DomainError(why.join('; '), 409, {
    code: VARIABLES_NOT_SET,
    variables: missing.map(({ name }) => name),
  });
}

/** What a run of a plan is given out of what a workspace has in `place`: every value set, for one whose Code step mentions them, and those `vars` names; refused when one of these is not set there. */
export function valuesGiven(
  { vars = [], allVars }: { vars?: readonly VariableUse[]; allVars?: true },
  place: ValuePlace,
  held: PlacedValues,
): Record<string, VariableValue> {
  const named = valuesFor(vars, place, held);
  return allVars ? { ...valuesSet(held), ...named } : named;
}

/** Those of `held` that are set. */
export function valuesSet(held: PlacedValues): Record<string, VariableValue> {
  return Object.fromEntries([...held].filter((entry): entry is [string, VariableValue] => entry[1] !== null));
}

/** Refuses a version that reads `uses` where one is not set, and holds their names FOR SHARE until the caller commits: a clear or a delete of one waits, and finds the version live. */
export async function holdValues(
  em: EntityManager,
  uses: readonly VariableUse[],
  place: ValuePlace,
): Promise<void> {
  if (uses.length === 0) return;
  await rawQuery(
    em,
    `SELECT 1 FROM workspace_vars WHERE org_id = $1 AND name = ANY($2) ORDER BY name FOR SHARE`,
    [place.orgId, uses.map(({ name }) => name)],
  );
  // Read once they are held, so a change that was under way is seen.
  valuesFor(uses, place, await valuesAt(em, place));
}

/** Whether `err` refuses a run or a version because a variable it uses has no value where it runs. */
export function isValueMissing(err: unknown): err is DomainError {
  return err instanceof DomainError && err.details?.code === VARIABLES_NOT_SET;
}

/** The names of all the variables a workspace has: the one a workflow is in, or `orgId`. */
export async function variableNames(
  em: EntityManager,
  at: { workflowId: string } | { orgId: string | null },
): Promise<ReadonlySet<string>> {
  const [where, id] =
    'workflowId' in at
      ? ['org_id = (SELECT org_id FROM workflows WHERE id = $1)', at.workflowId]
      : ['org_id = $1', at.orgId];
  const rows = await rawQuery<{ name: string }>(em, `SELECT name FROM workspace_vars WHERE ${where}`, [id]);
  return new Set(rows.map(({ name }) => name));
}

function named(uses: VariableUse[]): string {
  const shown = uses
    .slice(0, MOST_NAMED)
    .map(({ name, node_name }) => `"${name}", which "${node_name}" uses`);
  const more = uses.length - shown.length;
  return `variable${uses.length > 1 ? 's' : ''} ${[...shown, ...(more > 0 ? [`${more} more`] : [])].join(', and ')}`;
}

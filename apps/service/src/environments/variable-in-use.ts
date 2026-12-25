import type { EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { codeStepsWithVars, type StepSaid, varsUsedBy } from '../compiler/vars-used';
import { rawQuery } from '../database/raw-query';
import { VARS_ROOT } from '../runtime/variable-rules';
import { liveVersionsOf, type LiveVersion } from './live-versions';

const MOST_NAMED = 3;

/**
 * Refuses (409) to take a variable away while a live version reads it: its value from the environments
 * `from`, or without them the variable itself. The caller holds its row FOR UPDATE, so none that reads it
 * goes live between this answer and the commit.
 */
export async function assertNotInUse(
  em: EntityManager,
  orgId: string,
  name: string,
  from?: ReadonlySet<string>,
): Promise<void> {
  const live = (await liveVersionsOf(em, orgId)).filter((row) => !from || from.has(row.environmentId));
  const reading = await versionsReading(em, name, live);
  const using = live.filter((row) => row.versionId !== null && reading.has(row.versionId));
  if (using.length === 0) return;
  throw new DomainError(
    `The variable "${name}" is in use: ${named(using)}. First make a version live there that doesn't use it`,
    409,
    {
      code: 'variable_in_use',
      used_by: using.map((row) => ({
        workflow_id: row.workflowId,
        workflow_name: row.workflowName,
        environment: row.environment,
      })),
    },
  );
}

async function versionsReading(
  em: EntityManager,
  name: string,
  live: LiveVersion[],
): Promise<ReadonlySet<string>> {
  // A version that uses the name has it in its text, so only those are read whole.
  const documents = await documentsHolding(em, name, live);
  return new Set(
    documents
      .filter(({ document }) => varsUsedBy(document).some((use) => use.name === name))
      .map(({ id }) => id),
  );
}

function documentsHolding(
  em: EntityManager,
  text: string,
  live: LiveVersion[],
): Promise<Array<{ id: string; document: Parameters<typeof varsUsedBy>[0] }>> {
  const ids = [...new Set(live.flatMap((row) => row.versionId ?? []))];
  if (ids.length === 0) return Promise.resolve([]);
  return rawQuery(
    em,
    `SELECT id, COALESCE(workflow_ir, workflow_json) AS document FROM workflow_versions
      WHERE id = ANY($1) AND strpos(COALESCE(workflow_ir, workflow_json)::text, $2) > 0`,
    [ids, text],
  );
}

/** A Code step that runs in an environment and mentions `$vars`. */
export interface LiveCodeStep extends StepSaid {
  workflow_id: string;
  workflow_name: string;
  environment_id: string;
  environment: string;
}

/** The live Code steps {@link assertNotInUse} can't answer for: one that reads a variable taken away fails from then on. */
export async function liveCodeStepsWithVars(em: EntityManager, orgId: string): Promise<LiveCodeStep[]> {
  const live = await liveVersionsOf(em, orgId);
  const documents = await documentsHolding(em, VARS_ROOT, live);
  const stepsOf = new Map(documents.map(({ id, document }) => [id, codeStepsWithVars(document)]));
  return live.flatMap((row) =>
    (stepsOf.get(row.versionId ?? '') ?? []).map((step) => ({
      workflow_id: row.workflowId,
      workflow_name: row.workflowName,
      environment_id: row.environmentId,
      environment: row.environment,
      ...step,
    })),
  );
}

function named(using: LiveVersion[]): string {
  const shown = using
    .slice(0, MOST_NAMED)
    .map(({ workflowName, environment }) => `"${workflowName}" in ${environment}`);
  const more = using.length - shown.length;
  return shown.join(', ') + (more > 0 ? ` and ${more} more` : '');
}

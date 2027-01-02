import type { EntityManager } from 'typeorm';

import type { EnvironmentEntity } from '../database/entities/environment.entity';
import { rawQuery } from '../database/raw-query';
import { PROD_ENV } from './env-name';

/** What one environment runs of one workflow; null when nothing is live there. */
export interface LiveVersion {
  workflowId: string;
  workflowName: string;
  environment: string;
  environmentId: string;
  versionId: string | null;
  /** Whether the workflow is switched off, in every environment. */
  switchedOff: boolean;
}

/** What every environment of a workspace runs of every workflow in it, by the rule `EnvPointersService.resolveVersionIdForEnv` answers for one, production first. */
export async function liveVersionsOf(em: EntityManager, orgId: string): Promise<LiveVersion[]> {
  const rows = await rawQuery<{
    workflow_id: string;
    workflow_name: string;
    active_version_id: string | null;
    switched_off: boolean;
    environment: string;
    environment_id: string;
    is_prod: boolean;
    version_id: string | null;
  }>(
    em,
    `SELECT w.id AS workflow_id, w.name AS workflow_name, w.active_version_id,
            w.switched_off_at IS NOT NULL AS switched_off,
            e.name AS environment, e.id AS environment_id, e.is_prod,
            (${envPointerSql('w.id', 'e.id', 'e.name')}) AS version_id
       FROM workflows w
       JOIN environments e ON e.org_id = w.org_id
      WHERE w.org_id = $1
      ORDER BY w.name, w.id, e.is_prod DESC, e.name`,
    [orgId],
  );
  return rows.map((row) => ({
    workflowId: row.workflow_id,
    workflowName: row.workflow_name,
    environment: row.environment,
    environmentId: row.environment_id,
    versionId:
      row.version_id ?? prodAlias({ isProd: row.is_prod, name: row.environment }, row.active_version_id),
    switchedOff: row.switched_off,
  }));
}

const versionIdsOf = (live: LiveVersion[]) => [...new Set(live.flatMap((row) => row.versionId ?? []))];

/** The documents of `live`, each version once. */
export async function documentsOf(
  em: EntityManager,
  live: LiveVersion[],
): Promise<Array<{ id: string; document: unknown }>> {
  const ids = versionIdsOf(live);
  if (ids.length === 0) return [];
  return rawQuery(
    em,
    `SELECT id, COALESCE(workflow_ir, workflow_json) AS document FROM workflow_versions WHERE id = ANY($1)`,
    [ids],
  );
}

/** The versions of `live` that have `text` in their documents, each once: only those are read whole. */
export async function documentsHolding<Doc>(
  em: EntityManager,
  live: LiveVersion[],
  text: string,
): Promise<Array<{ id: string; document: Doc }>> {
  const ids = versionIdsOf(live);
  if (ids.length === 0) return [];
  return rawQuery(
    em,
    `SELECT id, COALESCE(workflow_ir, workflow_json) AS document FROM workflow_versions
      WHERE id = ANY($1) AND strpos(COALESCE(workflow_ir, workflow_json)::text, $2) > 0`,
    [ids, text],
  );
}

/** Which versions of `live` use `text` as `uses` finds in their documents; one that uses it has it in its text. */
export async function versionsThatUse<Doc>(
  em: EntityManager,
  live: LiveVersion[],
  text: string,
  uses: (document: Doc) => boolean,
): Promise<ReadonlySet<string | null>> {
  const documents = await documentsHolding<Doc>(em, live, text);
  return new Set(documents.filter(({ document }) => uses(document)).map(({ id }) => id));
}

/** A workflow's pointer for an environment row, over SQL expressions: the one carrying the row's id, else one that carries only its name. */
export function envPointerSql(workflowId: string, environmentId: string, environmentName: string): string {
  return `SELECT version_id FROM workflow_env_pointers
           WHERE workflow_id = ${workflowId}
             AND (environment_id = ${environmentId}
                  OR (environment_id IS NULL AND lower(environment) = ${environmentName}))
           ORDER BY (environment_id IS NULL)
           LIMIT 1`;
}

/** What production runs when it has no pointer row. */
export function prodAlias(
  env: Pick<EnvironmentEntity, 'isProd' | 'name'>,
  activeVersionId: string | null,
): string | null {
  return env.isProd || env.name === PROD_ENV ? activeVersionId : null;
}

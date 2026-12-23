import { failureLines, type FailureLines, failureReport } from '../compiler/failure-words';
import { sqlOverClient, type Sql } from '../database/sql-port';
import { envPointerSql, prodAlias } from '../environments/live-versions';
import { connectDatabase, runCli } from './operator-cli';

interface LiveVersion {
  workflowId: string;
  name: string;
  versionId: string;
  environments: string[];
}

/**
 * List what changes for the live workflows in a coming version once a step with an error output fails, reading only:
 *
 *   pnpm workflows:failure-report
 */
async function main(): Promise<void> {
  const db = await connectDatabase();
  try {
    const sql = sqlOverClient(db);
    const versions = await liveVersions(sql);
    const told: FailureLines[] = [];
    for (const version of versions) {
      const document = await documentOf(sql, version.versionId);
      if (document) told.push(failureLines(titleOf(version, versions), document));
    }
    for (const line of failureReport(told)) process.stdout.write(`${printable(line)}\n`);
  } finally {
    await db.end();
  }
}

/** Every version some environment runs, once each, by the name of its workflow. */
async function liveVersions(sql: Sql): Promise<LiveVersion[]> {
  const rows = await sql<{
    workflow_id: string;
    workflow_name: string;
    active_version_id: string | null;
    environment: string;
    is_prod: boolean;
    version_id: string | null;
  }>(
    `SELECT w.id AS workflow_id, w.name AS workflow_name, w.active_version_id, e.name AS environment, e.is_prod,
            (${envPointerSql('w.id', 'e.id', 'e.name')}) AS version_id
       FROM workflows w
       JOIN environments e ON e.org_id = w.org_id
      ORDER BY w.name, w.id, e.is_prod DESC, e.name`,
  );
  const live = new Map<string, LiveVersion>();
  for (const row of rows) {
    const env = { isProd: row.is_prod, name: row.environment };
    const versionId = row.version_id ?? prodAlias(env, row.active_version_id);
    if (!versionId) continue;
    const known = live.get(versionId);
    if (known) known.environments.push(row.environment);
    else
      live.set(versionId, {
        workflowId: row.workflow_id,
        name: row.workflow_name,
        versionId,
        environments: [row.environment],
      });
  }
  return [...live.values()];
}

async function documentOf(sql: Sql, versionId: string): Promise<Record<string, unknown> | undefined> {
  const [row] = await sql<{ document: Record<string, unknown> }>(
    `SELECT COALESCE(workflow_ir, workflow_json) AS document FROM workflow_versions WHERE id = $1`,
    [versionId],
  );
  return row?.document;
}

function titleOf({ workflowId, name, environments }: LiveVersion, all: readonly LiveVersion[]): string {
  const namesake = all.some((other) => other.name === name && other.workflowId !== workflowId);
  return `${name}${namesake ? ` ${workflowId}` : ''} (${environments.join(', ')})`;
}

// A name is what somebody typed: nothing in it may steer the terminal it is printed on.
const printable = (line: string): string => line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

runCli(main);

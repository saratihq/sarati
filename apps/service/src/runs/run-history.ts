import { ENDED_REVIEW_STATUSES } from '../database/entities/review.entity';
import { ENDED_RUN_STATUSES } from '../database/entities/runtime-run.entity';

const quoted = (values: readonly string[]): string => `(${values.map((v) => `'${v}'`).join(', ')})`;

/** The ended statuses as a SQL list, spelled as migration 051's partial index spells them. */
export const ENDED_RUNS_SQL = quoted(ENDED_RUN_STATUSES);

/** The order the editor's sample is served in: the newest finished first, then the highest id. */
export const SAMPLE_ORDER = 'finished_at DESC NULLS LAST, id DESC';

/** SQL test that the run `alias` may be a caller's sample of its workflow: completed with outputs, of a workflow that exists. */
export function sampleSource(alias: string): string {
  return `${alias}.workflow_id IS NOT NULL AND ${alias}.status = 'completed' AND ${alias}.outputs IS NOT NULL`;
}

/** SQL test that no key and no agent started the run `alias`: a person did, or a trigger, or it is too old to say. */
export function notByAKey(alias: string): string {
  return `COALESCE(${alias}.started_by_kind, 'person') = 'person'`;
}

/** The CTE `tree`: the run `root` names and every run it called, through `parent_run_id`. */
export function treeOf(root: string): string {
  return `WITH RECURSIVE tree AS (
      SELECT ${root} AS id
      UNION ALL
      SELECT c.id FROM runtime_runs c JOIN tree t ON c.parent_run_id = t.id
    )`;
}

/** SQL test that the run `alias` is a top-level run whose whole tree ended more than `hoursParam` hours ago: its DBOS record may go. */
export function endedPastAge(alias: string, hoursParam: string): string {
  const cutoff = `now() - make_interval(hours => ${hoursParam}::int)`;
  return `${alias}.parent_run_id IS NULL AND ${alias}.status IN ${ENDED_RUNS_SQL} AND ${alias}.finished_at < ${cutoff}
    AND NOT EXISTS (
      ${treeOf(`${alias}.id`)}
      SELECT 1 FROM tree JOIN runtime_runs d ON d.id = tree.id
       WHERE d.status NOT IN ${ENDED_RUNS_SQL} OR d.finished_at IS NULL OR d.finished_at >= ${cutoff})`;
}

/** SQL test that the run `alias` is still read from its rows: a live caller's sample, or a side of the last test of a review still open. */
export function keptRun(alias: string): string {
  return `((${sampleSource(alias)}
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = ${alias}.user_id AND u.deleted_at IS NULL)
      AND ${alias}.id = (
      SELECT s.id FROM runtime_runs s
       WHERE s.workflow_id = ${alias}.workflow_id AND s.user_id = ${alias}.user_id AND ${sampleSource('s')}
       ORDER BY ${SAMPLE_ORDER} LIMIT 1))
    OR (${alias}.review_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM workflow_reviews v
       WHERE v.id = ${alias}.review_id AND v.status NOT IN ${quoted(ENDED_REVIEW_STATUSES)}
         AND ${alias}.run_id IN (v.last_test -> 'base' ->> 'run_id', v.last_test -> 'head' ->> 'run_id'))))`;
}

/** SQL test that a run of the tree rooted at `alias` is {@link keptRun}. */
export function treeKept(alias: string): string {
  return `EXISTS (
      ${treeOf(`${alias}.id`)}
      SELECT 1 FROM tree JOIN runtime_runs k ON k.id = tree.id WHERE ${keptRun('k')})`;
}

/** SQL test that the run `alias` is a top-level run whose whole tree has ended, at any age: an erased workspace's tree may go, kept or not. */
export function endedTree(alias: string): string {
  return `${alias}.parent_run_id IS NULL AND ${alias}.status IN ${ENDED_RUNS_SQL} AND ${alias}.finished_at IS NOT NULL
    AND NOT EXISTS (
      ${treeOf(`${alias}.id`)}
      SELECT 1 FROM tree JOIN runtime_runs d ON d.id = tree.id
       WHERE d.status NOT IN ${ENDED_RUNS_SQL} OR d.finished_at IS NULL)`;
}

/** SQL test that the tree rooted at `alias` is {@link endedPastAge} and none of it is kept: its rows may go too. */
export function expiredRunTree(alias: string, hoursParam: string): string {
  return `${endedPastAge(alias, hoursParam)} AND NOT ${treeKept(alias)}`;
}

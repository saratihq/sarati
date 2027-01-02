import type { EntityManager } from 'typeorm';

import { rawQuery } from '../database/raw-query';
import type { RuntimeRunEntity } from '../database/entities/runtime-run.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import type { WorkflowIR } from '../ir/models';
import type { Answer } from '../runtime/run-answers';
import type { TraceEntry } from '../runtime/run-plan';
import { stepNameIn, truncatedValueOf } from '../runtime/run-recorder.service';
import { extractChatReply, visitorReply } from '../runtime/terminal-output';
import type { TeamKeyReach } from './run-access';
import { type FailedStep, failedNodeIdSql, STOPPED_WITH_ITS_RUN, toldRunError } from './run-failure';

/** What stands in for the steps and links of a run a key or agent of a team workspace is not shown whole. */
export interface TeamRunTold {
  /** What the workflow answered, on a real run this key may read the answer of: one that finished, or whose Reply step has run. */
  answer?: unknown;
  failed_node_id: string | null;
  /** What was left out, and why. */
  note: string;
}

const ANSWER_ONLY =
  'In a team workspace an assistant is told what a workflow it called answered and which step failed, not what its steps returned.';

const ANSWER_CUT = ' Its answer was too long to keep whole with the run, so it is left out here.';

const outlineOnly = (dryRun: boolean): string =>
  `In a team workspace only the key or assistant that started this run${dryRun ? ', or one with "connection:use",' : ''} sees more than how it ended.`;

/** The run a team key asks about, as its row has it. */
type Asked = Pick<RuntimeRunEntity, 'id' | 'dryRun' | 'startedById' | 'workflowVersionId' | 'answeredBy'>;

/** Whether `reach` is shown more of the run than how it ended: it started it, or may use the accounts a dry run read from. */
function seesInside(reach: TeamKeyReach, run: Pick<Asked, 'dryRun' | 'startedById'>): boolean {
  return run.startedById === reach.id || (run.dryRun && reach.usesAccounts);
}

/** Whether `reach` is shown the run's steps, errors and links: only a dry run's, which its person's own accounts fed. */
export function seesSteps(reach: TeamKeyReach, run: Pick<Asked, 'dryRun' | 'startedById'>): boolean {
  return run.dryRun && seesInside(reach, run);
}

/** Why `reach` is not shown the run's steps. */
export function whyLess(reach: TeamKeyReach, run: Pick<Asked, 'dryRun' | 'startedById'>): string {
  return seesInside(reach, run) ? ANSWER_ONLY : outlineOnly(run.dryRun);
}

/** What is told of a run whose steps `reach` is not shown, and its error in our words. */
export async function toldInstead(
  em: EntityManager,
  reach: TeamKeyReach,
  run: Asked,
  ended: { status: string; outputs?: Record<string, unknown>; error?: string | null },
): Promise<{ told: TeamRunTold; error: string | undefined }> {
  const failure = (await failuresOf(em, [run.id])).get(run.id);
  const reply = seesInside(reach, run) ? await replyOf(em, run, ended) : undefined;
  // The start of a cut one is raw text, where what a step returned can't be told from the answer.
  const cut = truncatedValueOf(reply) !== null;
  return {
    told: {
      ...(reply === undefined || cut ? {} : { answer: visitorReply(reply) }),
      failed_node_id: failure?.failed?.id ?? null,
      note: `${whyLess(reach, run)}${cut ? ANSWER_CUT : ''}`,
    },
    error: toldRunError(ended.error ?? null, failure) ?? undefined,
  };
}

/** The errors of `runs` as {@link toldInstead} words them, by run id, for a list. */
export async function toldErrors(
  em: EntityManager,
  runs: { id: string; error: string | null }[],
): Promise<Map<string, string | null>> {
  const failures = await failuresOf(
    em,
    runs.filter((run) => run.error !== null).map((run) => run.id),
  );
  return new Map(runs.map((run) => [run.id, toldRunError(run.error, failures.get(run.id))]));
}

/** The step that ended each of the runs `ids`, by the name it had as the run started; a run missing here took no step. */
async function failuresOf(
  em: EntityManager,
  ids: string[],
): Promise<Map<string, { failed: FailedStep | null }>> {
  const runs = await rawQuery<{
    id: string;
    step_names: unknown;
    took_a_step: boolean;
    failed_node_id: string | null;
  }>(
    em,
    `SELECT r.id, r.plan -> 'step_names' AS step_names,
            EXISTS (SELECT 1 FROM runtime_run_steps s WHERE s.run_id = r.id) AS took_a_step,
            ${failedNodeIdSql('r.id', '$2')} AS failed_node_id
       FROM runtime_runs r WHERE r.id = ANY($1)`,
    [ids, STOPPED_WITH_ITS_RUN],
  );
  return new Map(
    runs
      .filter((run) => run.took_a_step)
      .map(({ id, step_names, failed_node_id: step }) => [
        id,
        { failed: step === null ? null : { id: step, name: stepNameIn(step_names, step) ?? step } },
      ]),
  );
}

// By the one rule a caller waiting for the answer is given it, its trace read back from when each step ended.
async function replyOf(
  em: EntityManager,
  run: Asked,
  ended: { status: string; outputs?: Record<string, unknown> },
): Promise<unknown> {
  // An answer that was given stands, however the run goes on or ends.
  const given = await givenBy(em, run);
  if (given) return given.value;
  if (ended.status !== 'completed') return undefined;
  const version = run.workflowVersionId
    ? await em.findOne(WorkflowVersionEntity, { where: { id: run.workflowVersionId } })
    : null;
  if (!version?.workflowIr) return undefined;
  const trace = await rawQuery<TraceEntry>(
    em,
    `SELECT step_key AS "nodeId", node_id AS node FROM runtime_run_steps
      WHERE run_id = $1 AND finished_at IS NOT NULL ORDER BY finished_at, started_at`,
    [run.id],
  );
  const ir = version.workflowIr as unknown as WorkflowIR;
  return extractChatReply(ir, { planId: '', outputs: ended.outputs ?? {}, trace }, null);
}

async function givenBy(em: EntityManager, run: Asked): Promise<Answer | null> {
  if (run.answeredBy === null) return null;
  const [step] = await rawQuery<Answer>(
    em,
    `SELECT output AS value FROM runtime_run_steps WHERE run_id = $1 AND step_key = $2`,
    [run.id, run.answeredBy],
  );
  return step ?? null;
}

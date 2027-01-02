import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { errorMessage } from '../common/error-message';
import { rawQuery } from '../database/raw-query';

/** How many unclean ends a step may be running in before it isn't run again. */
export const STRIKES_MAX = 3;

/** How many ends of the service may each cost a step rounds that are given up in a run, none of its rounds having ended by itself since, before no later one is started. */
export const ENDS_IN_A_ROW_MAX = 3;

/** How many may in all, whatever ended between them. */
export const ENDS_IN_ALL_MAX = 10;

const MAYBE_ANOTHER = 'Another step may have been the cause.';

/** What a step says that isn't run again, the service having ended `strikes` times while it ran; fewer than the most when an earlier round of it was given up. */
export const givenUpText = (strikes: number): string =>
  strikes >= STRIKES_MAX
    ? `The service stopped unexpectedly ${strikes} times while this step was running, so it was not tried again. ${MAYBE_ANOTHER}`
    : `The service stopped unexpectedly while this step was running, as it had in an earlier round, so it was not tried again. ${MAYBE_ANOTHER}`;

/** What a round of a step says that isn't started, `ends` of the service having cost it rounds in its run: as many as may in a row, or in all. There were more, the first round being tried again. */
export const notStartedText = (ends: number): string =>
  `The service stopped unexpectedly at least ${ends} times${ends === ENDS_IN_A_ROW_MAX ? ' in a row' : ''} while this step was running, so it is not started again in this run. ${MAYBE_ANOTHER}`;

// The most steps one line of the log names.
const NAMED_MAX = 20;

// The most one statement before the launch may take: a step's count is worth less than the start.
const STATEMENT_MAX_MS = 10_000;

const UNFINISHED = `status IN ('running', 'waiting')`;

const BEGIN = `
  WITH this AS (
    UPDATE instance_state SET starts = starts + 1, unsettled_starts = unsettled_starts + 1
    RETURNING starts, starts - 1 AS before, unsettled_starts - 1 AS failed, told_to_stop IS DISTINCT FROM starts - 1 AS unclean
  )
  SELECT starts, before, failed, unclean FROM this`;

// Gives a strike to each step at work when the start $1 ended: only of a kind that is refused for it, not one that waits,
// be it for its next try, and of a called workflow its own step, not the step that called it, whose count then begins again.
// One that calls begins before what it calls does: cut off in between, it gets none while a step inside was at work in the start before,
// so only a service that goes down each time as it takes the called run up again gives it up.
// Each run is looked up by its index (OFFSET 0) and each step meets only its run's calls (the window), however few rows the planner expects.
const STRIKE = `
  WITH RECURSIVE unfinished AS (
    SELECT id, parent_run_id, parent_step_key FROM runtime_runs WHERE parent_run_id IS NULL AND ${UNFINISHED}
    UNION ALL
    SELECT called.* FROM unfinished u CROSS JOIN LATERAL (
      SELECT id, parent_run_id, parent_step_key FROM runtime_runs
       WHERE parent_run_id = u.id AND ${UNFINISHED} OFFSET 0) called
  ), open AS (
    SELECT s.*, u.parent_run_id, u.parent_step_key FROM unfinished u CROSS JOIN LATERAL (
      SELECT id, run_id, step_key, kind, begun_in, next_try_at FROM runtime_run_steps
       WHERE run_id = u.id AND status = 'running' AND begun_in >= $1::bigint - 1 OFFSET 0) s
  ), by_run AS (
    SELECT id, step_key, kind,
           array_agg(called_by) FILTER (WHERE called_by IS NOT NULL) OVER (PARTITION BY run_id) AS calls
      FROM (
        SELECT run_id, id, step_key, kind, NULL AS called_by FROM open
         WHERE begun_in = $1::bigint AND kind IN ('action', 'code', 'agent', 'callWorkflow', 'reply') AND next_try_at IS NULL
        UNION ALL
        SELECT DISTINCT parent_run_id, NULL::uuid, NULL, NULL, parent_step_key FROM open WHERE parent_run_id IS NOT NULL
      ) steps_and_calls
  ), at_work AS (
    SELECT id, EXISTS (
         SELECT 1 FROM unnest(calls) AS call
          WHERE call = step_key OR (kind = 'agent' AND starts_with(call, step_key || '#'))) AS inside
      FROM by_run WHERE id IS NOT NULL
  ), counted AS (
    UPDATE runtime_run_steps s SET strikes = CASE WHEN a.inside THEN 0 ELSE s.strikes + 1 END FROM at_work a
     WHERE s.id = a.id AND (NOT a.inside OR s.strikes > 0)
    RETURNING s.strikes
  )
  SELECT count(*) FILTER (WHERE strikes > 0)::int AS struck FROM counted`;

// Every step with a strike in a run tree that goes on, ended called runs of it included, with the tree's root.
const STRUCK = `
  WITH RECURSIVE up AS (
    SELECT s.id, s.run_id, s.step_key, s.strikes, s.given_up, s.begun_in, s.status = 'running' AS at_work,
           r.workflow_id, r.id AS root, r.parent_run_id AS parent, r.status
      FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id WHERE s.strikes > 0
    UNION ALL
    SELECT u.id, u.run_id, u.step_key, u.strikes, u.given_up, u.begun_in, u.at_work,
           u.workflow_id, p.id, p.parent_run_id, p.status
      FROM up u JOIN runtime_runs p ON p.id = u.parent
  )
  SELECT id, run_id, step_key, strikes, given_up, begun_in, at_work, root,
         CASE WHEN root <> run_id THEN workflow_id::text END AS workflow
    FROM up WHERE parent IS NULL AND ${UNFINISHED} ORDER BY run_id, step_key`;

// In how many ends of the service rounds of step $3, of the called workflow $2 or of the root's own, were cut off that were given up in the run tree $1, since one of it
// last ended by itself, those only refused left out, and which are still at work beside round $5 of run $4. One that ended while a given up one was at work counts as having ended after it.
const IN_A_ROW = `
  WITH RECURSIVE tree AS (
    SELECT id, workflow_id FROM runtime_runs WHERE id = $1
    UNION ALL
    SELECT r.id, r.workflow_id FROM runtime_runs r JOIN tree t ON r.parent_run_id = t.id
  ), rounds AS (
    SELECT s.id, s.run_id, s.step_key, s.started_at, s.finished_at, s.given_up, s.strikes, s.begun_in
      FROM tree t JOIN runtime_run_steps s ON s.run_id = t.id
     WHERE s.node_id = $3 AND CASE WHEN $2::text IS NULL THEN t.id = $1 ELSE t.id <> $1 AND t.workflow_id::text = $2 END
  )
  SELECT count(DISTINCT begun_in) FILTER (WHERE given_up AND strikes > 0 AND started_at > (
           SELECT COALESCE(max(finished_at), '-infinity') FROM rounds WHERE NOT given_up))::int AS in_a_row,
         COALESCE(array_agg(id) FILTER (WHERE finished_at IS NULL AND NOT given_up AND (run_id, step_key) <> ($4, $5)), '{}') AS still_at_work
    FROM rounds`;

const ONE_ENDED = `
  SELECT 1 FROM runtime_run_steps WHERE id = ANY($1) AND finished_at IS NOT NULL AND NOT given_up LIMIT 1`;

interface Begun {
  starts: string;
  before: string;
  failed: number;
  unclean: boolean;
}

interface Struck {
  id: string;
  run_id: string;
  step_key: string;
  strikes: number;
  given_up: boolean;
  begun_in: string;
  at_work: boolean;
  root: string;
  workflow: string | null;
}

/** A step of a run: `root` is its run tree's, and `workflow` the called one it is in, null in the root's own. */
export interface StepAt {
  runId: string;
  stepKey: string;
  root: string;
  workflow: string | null;
}

// No id in a drawn workflow holds a "/".
const nodeIn = (stepKey: string): string => stepKey.slice(stepKey.lastIndexOf('/') + 1);

// One step of a workflow in a run tree, whichever round, call or error output it runs in.
const stepOfWorkflow = ({ root, workflow, stepKey }: Omit<StepAt, 'runId'>): string =>
  JSON.stringify([root, workflow, nodeIn(stepKey)]);

const stepOf = ({ root, workflow, step_key }: Struck): string =>
  stepOfWorkflow({ root, workflow, stepKey: step_key });

/** Counts how often the service ended without being told to while a step was running, so one that takes it down each time isn't run for ever. */
@Injectable()
export class UncleanEnds {
  private readonly logger = new Logger(UncleanEnds.name);
  private start: string | null = null;
  // By run, then by step key.
  private readonly struck = new Map<string, Map<string, { strikes: number; givenUp: boolean }>>();
  // By step of a workflow in a run tree, the starts whose ends cost it rounds that were given up.
  private readonly lostIn = new Map<string, Set<string>>();
  // By step too, once that is so many that it matters whether they were in a row: the rounds still at work, one of which may yet
  // end by itself, or null once one did. It holds for this start, in which no more are given up.
  private readonly stillAtWork = new Map<string, string[] | null>();

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** This start's number, which each step that begins notes; null before {@link begin}, and where DBOS is off. */
  get thisStart(): string | null {
    return this.start;
  }

  /** Numbers this start and counts the end of the one before it; answers how many starts in a row before this one hadn't lasted. A lock held longer than `lockTimeoutMs`, or a statement that takes longer than `statementMaxMs`, costs what it is on, the count of the steps it may be, and never the start. */
  async begin(lockTimeoutMs: number, statementMaxMs = STATEMENT_MAX_MS): Promise<number> {
    const within = <T>(work: (em: EntityManager) => Promise<T>): Promise<T> =>
      this.dataSource.transaction(async (em) => {
        await em.query(
          `SET LOCAL lock_timeout = ${lockTimeoutMs}; SET LOCAL statement_timeout = ${statementMaxMs}`,
        );
        return work(em);
      });
    const [begun] = await within((em) => rawQuery<Begun>(em, BEGIN));
    if (!begun) return 0;
    this.start = begun.starts;
    if (begun.unclean) {
      await this.orGoOn('count the steps that were running when the service ended', async () => {
        const [counted] = await within((em) => rawQuery<{ struck: number }>(em, STRIKE, [begun.before]));
        if (!counted?.struck) return;
        this.logger.warn(
          `The service had ended without being told to, with ${counted.struck} step(s) running, which it runs again`,
        );
      });
    }
    await this.orGoOn('read which steps were running when the service ended', async () => {
      const now = this.giveUp(await within((em) => rawQuery<Struck>(em, STRUCK)));
      if (now.length === 0) return;
      this.nameGivenUp(now);
      const ids = now.map(({ id }) => id);
      await within((em) =>
        em.query(`UPDATE runtime_run_steps SET given_up = true WHERE id = ANY($1)`, [ids]),
      );
    });
    return begun.failed;
  }

  /** This start was told to stop: what is running when it ends, however it ends, gets no strike. */
  async toldToStop(): Promise<void> {
    if (this.start === null) return;
    try {
      await this.dataSource.query(`UPDATE instance_state SET told_to_stop = starts WHERE starts = $1`, [
        this.start,
      ]);
    } catch (err) {
      this.logger.warn(`Couldn't record that this start was told to stop: ${errorMessage(err)}`);
    }
  }

  /** Why a step isn't run, or null: it was given up, or so many ends cost it rounds that no later one is started. */
  async refusal(at: StepAt): Promise<string | null> {
    const own = this.struck.get(at.runId)?.get(at.stepKey);
    if (own?.givenUp) return givenUpText(own.strikes);
    const ends = await this.tooManyEnds(at);
    return ends !== null && (await this.neverStarted(at)) ? notStartedText(ends) : null;
  }

  /** A part of the step ended, an agent's model turn or tool call: its count begins again. */
  async movedOn(scopedRunId: string, stepKey: string): Promise<void> {
    if (!this.struck.get(scopedRunId)?.delete(stepKey)) return;
    try {
      await this.dataSource.query(
        `UPDATE runtime_run_steps SET strikes = 0 WHERE run_id = $1 AND step_key = $2`,
        [scopedRunId, stepKey],
      );
    } catch (err) {
      this.logger.warn(
        `Couldn't clear the strikes of ${stepKey} of run ${scopedRunId}: ${errorMessage(err)}`,
      );
    }
  }

  // Takes note of every step with a strike, and answers those given up from now on: at its last strike, or at its first once another round of it was.
  private giveUp(steps: Struck[]): Struck[] {
    const spent = steps.filter((step) => step.given_up || step.strikes >= STRIKES_MAX);
    const hasOne = new Set(spent.map(stepOf));
    const now = steps.filter((step) => step.at_work && !step.given_up && hasOne.has(stepOf(step)));
    const givenUp = new Set([...spent, ...now]);
    for (const step of steps) {
      const run = this.struck.get(step.run_id) ?? new Map<string, { strikes: number; givenUp: boolean }>();
      this.struck.set(
        step.run_id,
        run.set(step.step_key, { strikes: step.strikes, givenUp: givenUp.has(step) }),
      );
    }
    for (const step of givenUp) {
      this.lostIn.set(stepOf(step), (this.lostIn.get(stepOf(step)) ?? new Set()).add(step.begun_in));
    }
    return now;
  }

  private async tooManyEnds(at: StepAt): Promise<number | null> {
    const step = stepOfWorkflow(at);
    const inAll = this.lostIn.get(step)?.size ?? 0;
    if (inAll >= ENDS_IN_ALL_MAX) return ENDS_IN_ALL_MAX;
    if (inAll < ENDS_IN_A_ROW_MAX) return null;
    try {
      return (await this.endedByItself(step, at)) ? null : ENDS_IN_A_ROW_MAX;
    } catch (err) {
      this.logger.warn(
        `Couldn't read which rounds of ${at.stepKey} of run ${at.runId} were given up, so it goes on: ${errorMessage(err)}`,
      );
      return null;
    }
  }

  // Whether a round of the step ended by itself since as many ends as may in a row cost it some.
  private async endedByItself(step: string, at: StepAt): Promise<boolean> {
    const atWork = this.stillAtWork.get(step);
    if (atWork === null) return true;
    if (atWork) {
      const ended =
        atWork.length > 0 && (await rawQuery(this.dataSource.manager, ONE_ENDED, [atWork])).length > 0;
      if (ended) this.stillAtWork.set(step, null);
      return ended;
    }
    const [given] = await rawQuery<{ in_a_row: number; still_at_work: string[] }>(
      this.dataSource.manager,
      IN_A_ROW,
      [...[at.root, at.workflow, nodeIn(at.stepKey)], ...[at.runId, at.stepKey]],
    );
    const goesOn = !given || given.in_a_row < ENDS_IN_A_ROW_MAX;
    this.stillAtWork.set(step, goesOn ? null : given.still_at_work);
    return goesOn;
  }

  // Marks the round given up unless it had ended before, as one of a called workflow that starts over: that one runs again.
  private async neverStarted({ runId, stepKey }: StepAt): Promise<boolean> {
    try {
      const [step] = await rawQuery<{ marked: boolean }>(
        this.dataSource.manager,
        `WITH marked AS (
           UPDATE runtime_run_steps SET given_up = true
            WHERE run_id = $1 AND step_key = $2 AND (finished_at IS NULL OR given_up) RETURNING 1
         )
         SELECT EXISTS (SELECT 1 FROM marked) AS marked`,
        [runId, stepKey],
      );
      return step?.marked === true;
    } catch (err) {
      this.logger.warn(`Couldn't read whether ${stepKey} of run ${runId} had ended: ${errorMessage(err)}`);
      return true;
    }
  }

  private async orGoOn(what: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      this.logger.warn(`Couldn't ${what}: ${errorMessage(err)}`);
    }
  }

  private nameGivenUp(steps: Struck[]): void {
    const named = steps.slice(0, NAMED_MAX).map(({ run_id, step_key }) => `${step_key} of run ${run_id}`);
    const more = steps.length > NAMED_MAX ? `, and ${steps.length - NAMED_MAX} more` : '';
    this.logger.warn(
      `The service ended without being told to ${STRIKES_MAX} times or more while these step(s) were running, or another round of them, so they fail now instead of being tried again: ${named.join(', ')}${more}`,
    );
  }
}

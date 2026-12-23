import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { errorMessage } from '../common/error-message';
import { rawQuery } from '../database/raw-query';

/** How many unclean ends a step may be running in before it isn't run again. */
export const STRIKES_MAX = 3;

/** What a step says that isn't run again, the service having ended `strikes` times while it ran. */
export const givenUpText = (strikes: number): string =>
  `The service stopped unexpectedly ${strikes} times while this step was running, so it was not tried again. Another step may have been the cause.`;

// The most steps one line of the log names.
const NAMED_MAX = 20;

const UNFINISHED = `status IN ('running', 'waiting')`;

// Counts this start, and gives a strike to each step at work when the start before it ended without being told to: only
// of a kind that is refused for it, not one that waits, and of a called workflow its own step, not the step that called it.
const BEGIN = `
  WITH RECURSIVE this AS (
    UPDATE instance_state SET starts = starts + 1, unsettled_starts = unsettled_starts + 1
    RETURNING starts, unsettled_starts - 1 AS failed, told_to_stop IS DISTINCT FROM starts - 1 AS unclean
  ), unfinished AS (
    SELECT id, parent_run_id, parent_step_key FROM runtime_runs
     WHERE (SELECT unclean FROM this) AND parent_run_id IS NULL AND ${UNFINISHED}
    UNION ALL
    SELECT r.id, r.parent_run_id, r.parent_step_key FROM runtime_runs r JOIN unfinished u ON r.parent_run_id = u.id
     WHERE r.${UNFINISHED}
  ), open AS (
    SELECT s.id, s.run_id, s.step_key, s.kind
      FROM unfinished u JOIN runtime_run_steps s ON s.run_id = u.id
     WHERE s.status = 'running' AND s.begun_in = (SELECT starts - 1 FROM this)
  ), struck AS (
    UPDATE runtime_run_steps s SET strikes = s.strikes + 1 FROM open o
     WHERE s.id = o.id AND o.kind IN ('action', 'code', 'agent', 'callWorkflow')
       AND NOT EXISTS (
         SELECT 1 FROM unfinished called JOIN open within ON within.run_id = called.id
          WHERE called.parent_run_id = o.run_id
            AND (called.parent_step_key = o.step_key
                 OR (o.kind = 'agent' AND starts_with(called.parent_step_key, o.step_key || '#'))))
    RETURNING 1
  )
  SELECT starts, failed, (SELECT count(*)::int FROM struck) AS struck FROM this`;

interface Struck {
  run_id: string;
  step_key: string;
  strikes: number;
}

/** Counts how often the service ended without being told to while a step was running, so one that takes it down each time isn't run for ever. */
@Injectable()
export class UncleanEnds {
  private readonly logger = new Logger(UncleanEnds.name);
  private start: string | null = null;
  private readonly struck = new Map<string, Map<string, number>>();

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** This start's number, which each step that begins notes; null before {@link begin}, and where DBOS is off. */
  get thisStart(): string | null {
    return this.start;
  }

  /** Numbers this start and counts the end of the one before it; answers how many starts in a row before this one hadn't lasted. */
  async begin(): Promise<number> {
    const { manager } = this.dataSource;
    const [begun] = await rawQuery<{ starts: string; failed: number; struck: number }>(manager, BEGIN);
    if (!begun) return 0;
    this.start = begun.starts;
    const steps = await rawQuery<Struck>(
      manager,
      `SELECT s.run_id, s.step_key, s.strikes FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id
        WHERE s.strikes > 0 AND r.${UNFINISHED} ORDER BY s.run_id, s.step_key`,
    );
    for (const { run_id, step_key, strikes } of steps) {
      const run = this.struck.get(run_id) ?? new Map<string, number>();
      this.struck.set(run_id, run.set(step_key, strikes));
    }
    if (begun.struck > 0) {
      this.logger.warn(
        `The service had ended without being told to, with ${begun.struck} step(s) running, which it runs again`,
      );
    }
    this.nameGivenUp(steps.filter(({ strikes }) => strikes >= STRIKES_MAX));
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

  /** How many unclean ends the step was running in, none counted from before a part of it last ended. */
  strikes(scopedRunId: string, stepKey: string): number {
    return this.struck.get(scopedRunId)?.get(stepKey) ?? 0;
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

  private nameGivenUp(steps: Struck[]): void {
    if (steps.length === 0) return;
    const named = steps.slice(0, NAMED_MAX).map(({ run_id, step_key }) => `${step_key} of run ${run_id}`);
    const more = steps.length > NAMED_MAX ? `, and ${steps.length - NAMED_MAX} more` : '';
    this.logger.warn(
      `The service ended without being told to ${STRIKES_MAX} times or more while these step(s) were running, so they fail now instead of being tried again: ${named.join(', ')}${more}`,
    );
  }
}

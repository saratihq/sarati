import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { failureEmailsOff, type EnvConfig } from '../config/env.config';
import { rawMutate, rawQuery } from '../database/raw-query';

const BATCH = 1000;

/** How long a workflow goes without failing before its failures are forgotten and the next one is a first again. */
export const FORGOTTEN_AFTER = `interval '7 days'`;

/** SQL true for a run that counts as its workflow failing and is not counted yet, spelled as migration 079's index spells it: one a trigger or a webhook started, called by no other run. One a person ran again is theirs to watch. */
export const uncountedFailure = (run: string): string =>
  `NOT ${run}.failure_counted AND ${run}.status = 'error' AND ${run}.source IN ('trigger', 'webhook') AND ${run}.parent_run_id IS NULL AND NOT ${run}.dry_run AND ${run}.workflow_id IS NOT NULL AND ${run}.started_by_kind IS NULL`;

// A run that took no step begins anew when its event is delivered again, so it is a failure only once that had its chance.
const MAY_BEGIN_ANEW = `COALESCE(r.finished_at, r.started_at) > now() - interval '10 minutes'
  AND NOT EXISTS (SELECT 1 FROM runtime_run_steps s WHERE s.run_id = r.id)`;

/** SQL for when an alert's next email is due once something else is wrong than its emails said: a day after the last one, even while they are a week apart. */
export const dueSooner = (alert: string): string =>
  `LEAST(${alert}.next_email_at, GREATEST(now(), (SELECT max(e.tried_at) FROM failure_emails e WHERE e.alert_id = ${alert}.id) + interval '1 day'))`;

/** Bounds how long the writes of `tx` wait for a lock and how long they take. */
export async function givesWay(tx: EntityManager): Promise<void> {
  // Shorter than PostgreSQL's deadlock check, so a count in anyone's way gives way, and one that waits never holds the pruning after it back.
  await tx.query(`SET LOCAL lock_timeout = '500ms'`);
  await tx.query(`SET LOCAL statement_timeout = '20s'`);
}

/** Counts each failed run once into its workflow and environment's `failure_alerts` row, from the runs themselves, whatever ended them. */
@Injectable()
export class FailedRunCounter {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  /** Counts what has failed since the last call until none is left, `signal` aborts or `maxMs` passes; nothing while this instance sends no such email. */
  async count(signal: AbortSignal, maxMs: number): Promise<void> {
    if (failureEmailsOff(this.config.get('env', { infer: true }))) return;
    const until = Date.now() + maxMs;
    await this.forget();
    let more = true;
    while (more && !signal.aborted && Date.now() < until) more = await this.countBatch();
  }

  private async forget(): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      await givesWay(tx);
      // Its runs and its trigger are each forgotten by themselves, and the row, whose emails keep one pace, once neither is left.
      await rawMutate(
        tx,
        `UPDATE failure_emails SET failures = 0 WHERE failures > 0 AND alert_id IN (
           SELECT id FROM failure_alerts WHERE last_failed_at <= now() - ${FORGOTTEN_AFTER})`,
      );
      await rawMutate(
        tx,
        `UPDATE failure_alerts SET failures = 0, first_failed_at = NULL, last_failed_at = NULL, last_run_id = NULL WHERE id IN (
           SELECT id FROM failure_alerts WHERE last_failed_at <= now() - ${FORGOTTEN_AFTER} FOR UPDATE SKIP LOCKED)`,
      );
      await rawMutate(
        tx,
        `UPDATE failure_alerts SET trigger_trouble = NULL, trigger_ended_at = NULL WHERE id IN (
           SELECT id FROM failure_alerts WHERE trigger_ended_at <= now() - ${FORGOTTEN_AFTER} FOR UPDATE SKIP LOCKED)`,
      );
      await rawMutate(
        tx,
        `DELETE FROM failure_alerts WHERE id IN (
           SELECT id FROM failure_alerts WHERE failures = 0 AND trigger_trouble IS NULL FOR UPDATE SKIP LOCKED)`,
      );
    });
  }

  // The mark and the count commit together, so a stop between them counts nothing and the next call counts it.
  private countBatch(): Promise<boolean> {
    return this.dataSource.transaction(async (tx) => {
      await givesWay(tx);
      const seen = await rawQuery<{ id: string; workflow_id: string; environment_id: string | null }>(
        tx,
        `SELECT r.id, r.workflow_id, r.environment_id FROM runtime_runs r
          WHERE ${uncountedFailure('r')} AND NOT (${MAY_BEGIN_ANEW}) ORDER BY r.finished_at, r.id LIMIT ${BATCH}`,
      );
      if (seen.length === 0) return false;
      // Before the runs, whose rows a workflow's or an environment's delete also writes; one being deleted is left to the next call.
      const workflows = await rawQuery<{ id: string }>(
        tx,
        `SELECT id FROM workflows WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE SKIP LOCKED`,
        [seen.map((run) => run.workflow_id)],
      );
      const environments = await rawQuery<{ id: string }>(
        tx,
        `SELECT id FROM environments WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE SKIP LOCKED`,
        [seen.map((run) => run.environment_id)],
      );
      const [row] = await rawQuery<{ counted: number }>(
        tx,
        `WITH counted AS (
           UPDATE runtime_runs SET failure_counted = true
            WHERE id IN (SELECT r.id FROM runtime_runs r
                          WHERE r.id = ANY($1::varchar[]) AND r.workflow_id = ANY($2::uuid[])
                            AND (r.environment_id IS NULL OR r.environment_id = ANY($3::uuid[]))
                            AND ${uncountedFailure('r')}
                            FOR UPDATE SKIP LOCKED)
           RETURNING id, workflow_id, environment_id, COALESCE(finished_at, started_at) AS failed_at
         ), alerts AS (
           INSERT INTO failure_alerts AS a (workflow_id, environment_id, failures, first_failed_at, last_failed_at, last_run_id)
           SELECT workflow_id, environment_id, count(*), min(failed_at), max(failed_at), (array_agg(id ORDER BY failed_at DESC, id DESC))[1]
             FROM counted
            WHERE environment_id IS NOT NULL AND failed_at > now() - ${FORGOTTEN_AFTER}
            GROUP BY workflow_id, environment_id
            ORDER BY workflow_id, environment_id
           ON CONFLICT (workflow_id, environment_id) DO UPDATE
              SET failures = a.failures + EXCLUDED.failures,
                  next_email_at = CASE WHEN a.failures = 0 THEN ${dueSooner('a')} ELSE a.next_email_at END,
                  first_failed_at = LEAST(a.first_failed_at, EXCLUDED.first_failed_at),
                  last_run_id = CASE WHEN a.last_failed_at IS NULL OR EXCLUDED.last_failed_at >= a.last_failed_at THEN EXCLUDED.last_run_id ELSE a.last_run_id END,
                  last_failed_at = GREATEST(a.last_failed_at, EXCLUDED.last_failed_at)
         )
         SELECT count(*)::int AS counted FROM counted`,
        [seen, workflows, environments].map((rows) => rows.map((row) => row.id)),
      );
      return seen.length === BATCH && (row?.counted ?? 0) > 0;
    });
  }
}

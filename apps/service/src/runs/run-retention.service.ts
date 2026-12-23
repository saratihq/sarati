import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { errorMessage } from '../common/error-message';
import { ShutdownDeadline, settlesWithin } from '../common/shutdown-deadline';
import type { EnvConfig } from '../config/env.config';
import { isLockNotAvailable } from '../database/pg-errors';
import { rawMutate, rawQuery } from '../database/raw-query';
import { DbosRuntime, type WorkflowState } from '../dbos/dbos-runtime';
import { FailedRunCounter } from './failed-run-counter';
import { endedPastAge, endedTree, expiredRunTree, treeKept, treeOf } from './run-history';

const BATCH = 100;
const CHUNK = 1_000;
const LOCK_TIMEOUT = '2s';
const BUDGET_MS = 10 * 60_000;
/** The most a pass spends counting failed runs before it deletes, counted or not. */
const COUNT_BUDGET_MS = 10_000;
const PAUSE_MS = 200;

/** What one pass did. */
export interface RetentionResult {
  /** Top-level runs deleted, each with its whole tree and its DBOS workflow. */
  deleted: number;
  /** Kept runs whose DBOS workflow was deleted, their rows left. */
  forgotten: number;
  /** Runs whose rows read ended while DBOS still runs their workflow, both left. */
  heldByDbos: number;
  /** Trees another transaction held, left to the next pass. */
  skipped: number;
}

interface Candidate {
  id: string;
  /** Its `finished_at` as text, keeping the microseconds the cursor compares. */
  finished_at: string;
  deletable: boolean;
}

/** What settling one tree did. */
export type TreeOutcome = 'deleted' | 'forgotten' | 'held' | 'busy' | 'kept' | 'stopped';

/** Which trees a settle may take, and which of those lose their rows, as SQL over the root `r` whose parameters follow the root's `$1`. */
interface TreeJudge {
  eligible: string;
  expired: string;
  params: unknown[];
}

const pastAge = (hours: number): TreeJudge => ({
  eligible: endedPastAge('r', '$2'),
  expired: expiredRunTree('r', '$2'),
  params: [hours],
});

const ERASED: TreeJudge = { eligible: endedTree('r'), expired: 'true', params: [] };

class RetentionStopped extends Error {
  constructor() {
    super('run retention stopped');
    this.name = 'RetentionStopped';
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Deletes finished run trees past RUN_HISTORY_MAX_AGE_HOURS, DBOS's record first (constitution row 27); one pass at a time. */
@Injectable()
export class RunRetentionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RunRetentionService.name);
  private passes: Promise<unknown> = Promise.resolve();
  private booting: Promise<void> = Promise.resolve();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly dbos: DbosRuntime,
    private readonly deadline: ShutdownDeadline,
    private readonly failures: FailedRunCounter,
  ) {}

  /** RUN_HISTORY_MAX_AGE_HOURS; 0 keeps every run. */
  get maxAgeHours(): number {
    return this.config.get('env', { infer: true }).runHistoryMaxAgeHours;
  }

  onApplicationBootstrap(): void {
    this.booting = this.bootPrune();
  }

  async onModuleDestroy(): Promise<void> {
    await settlesWithin(this.booting, this.deadline.remainingMs());
  }

  /** Settles once the pass started at boot has run. */
  booted(): Promise<void> {
    return this.booting;
  }

  /** One pass, after any pass under way; it stops at `signal` or its budget, counted from this call, leaving every tree whole. */
  prune(signal: AbortSignal): Promise<RetentionResult> {
    const budget = new AbortController();
    // Cleared as the pass ends: an AbortSignal.timeout would hold every pass in memory until its budget ran out.
    const timer = setTimeout(() => budget.abort(), BUDGET_MS);
    const stop = AbortSignal.any([signal, budget.signal]);
    const pass = this.passes.then(() => this.pass(stop)).finally(() => clearTimeout(timer));
    this.passes = pass.catch(() => undefined);
    return pass;
  }

  /** The pass's log line, or null when it did nothing. */
  summary(r: RetentionResult): string | null {
    if (r.deleted + r.forgotten + r.heldByDbos + r.skipped === 0) return null;
    return (
      `run retention: deleted ${r.deleted} run(s) finished more than ${this.maxAgeHours} h ago; ` +
      `dropped the durable record of ${r.forgotten} kept run(s); left ${r.heldByDbos} that DBOS still runs; skipped ${r.skipped} busy`
    );
  }

  private async bootPrune(): Promise<void> {
    try {
      const line = this.summary(await this.prune(this.deadline.signal));
      if (line) this.logger.log(line);
    } catch (err) {
      this.logger.error(`run retention at boot failed: ${errorMessage(err)}`);
    }
  }

  private async pass(stop: AbortSignal): Promise<RetentionResult> {
    const result: RetentionResult = { deleted: 0, forgotten: 0, heldByDbos: 0, skipped: 0 };
    const hours = this.maxAgeHours;
    if (hours <= 0) return result;
    await this.countFailures(stop);
    const dbosOn = this.config.get('env', { infer: true }).dbosEnabled;
    let after = { at: '-infinity', id: '' };
    while (!stop.aborted) {
      const batch = await rawQuery<Candidate>(
        this.dataSource.manager,
        `SELECT r.id, r.finished_at::text AS finished_at, NOT ${treeKept('r')} AS deletable
           FROM runtime_runs r
          WHERE ${endedPastAge('r', '$1')} AND (r.finished_at, r.id) > ($2::timestamptz, $3)
          ORDER BY r.finished_at, r.id
          LIMIT ${BATCH}`,
        [hours, after.at, after.id],
      );
      const states =
        dbosOn && batch.length > 0 && !stop.aborted
          ? await this.dbos.workflowStates(batch.map((t) => t.id))
          : null;
      const before = result.deleted + result.forgotten;
      for (const tree of batch) {
        if (stop.aborted) return result;
        this.count(await this.visit(tree, states?.get(tree.id), hours, dbosOn, stop), result);
        after = { at: tree.finished_at, id: tree.id };
      }
      if (batch.length < BATCH) break;
      if (result.deleted + result.forgotten > before) await pause(PAUSE_MS, stop);
    }
    return result;
  }

  // A run deleted uncounted is missing from its workflow's failure email, and history is deleted on time all the same.
  private async countFailures(stop: AbortSignal): Promise<void> {
    try {
      await this.failures.count(stop, COUNT_BUDGET_MS);
    } catch (err) {
      this.logger.warn(
        `run retention could not count failed runs first, and deletes all the same: ${errorMessage(err)}`,
      );
    }
  }

  private visit(
    tree: Candidate,
    state: WorkflowState | undefined,
    hours: number,
    dbosOn: boolean,
    stop: AbortSignal,
  ): Promise<TreeOutcome> {
    if (state === 'live') return Promise.resolve('held');
    if (!state && !tree.deletable) return Promise.resolve('kept');
    return this.settleTree(tree.id, pastAge(hours), dbosOn, stop);
  }

  /** Deletes a tree of an erased workspace whole once it has ended, at any age and kept or not, DBOS first, as a pass settles a tree (constitution rows 27 and 29). */
  eraseTree(root: string): Promise<TreeOutcome> {
    const dbosOn = this.config.get('env', { infer: true }).dbosEnabled;
    return this.settleTree(root, ERASED, dbosOn, this.deadline.signal);
  }

  private count(outcome: TreeOutcome, result: RetentionResult): void {
    if (outcome === 'deleted') result.deleted++;
    if (outcome === 'forgotten') result.forgotten++;
    if (outcome === 'held') result.heldByDbos++;
    if (outcome === 'busy') result.skipped++;
  }

  // Under the tree's row locks, which a resend's re-arm holds across its start, DBOS is asked again and let go of before the rows.
  private async settleTree(
    root: string,
    judge: TreeJudge,
    dbosOn: boolean,
    stop: AbortSignal,
  ): Promise<TreeOutcome> {
    try {
      return await this.dataSource.transaction(async (tx) => {
        await tx.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
        const runs = await rawQuery<{ id: string }>(
          tx,
          `${treeOf('$1::varchar')}
           SELECT r.id FROM runtime_runs r WHERE r.id IN (SELECT id FROM tree) ORDER BY r.id FOR UPDATE OF r NOWAIT`,
          [root],
        );
        const [row] = await rawQuery<{ expired: boolean }>(
          tx,
          `SELECT ${judge.expired} AS expired FROM runtime_runs r WHERE r.id = $1 AND ${judge.eligible}`,
          [root, ...judge.params],
        );
        if (!row) return 'kept';
        if (stop.aborted) throw new RetentionStopped();
        const state = dbosOn ? (await this.dbos.workflowStates([root])).get(root) : undefined;
        if (state === 'live') return 'held';
        if (state === 'ended') await this.dbos.forgetWorkflow(root);
        if (!row.expired) return state ? 'forgotten' : 'kept';
        const ids = runs.map((run) => run.id);
        const inChunks = async (sql: string): Promise<void> => {
          for (;;) {
            if (stop.aborted) throw new RetentionStopped();
            if ((await rawMutate(tx, sql, [ids])) < CHUNK) return;
          }
        };
        await inChunks(
          `DELETE FROM runtime_run_steps WHERE id IN (SELECT id FROM runtime_run_steps WHERE run_id = ANY($1) LIMIT ${CHUNK})`,
        );
        await inChunks(
          `DELETE FROM runtime_blobs WHERE id IN (SELECT id FROM runtime_blobs WHERE run_id = ANY($1) LIMIT ${CHUNK})`,
        );
        if (stop.aborted) throw new RetentionStopped();
        await rawMutate(tx, `DELETE FROM runtime_runs WHERE id = ANY($1)`, [ids]);
        return 'deleted';
      });
    } catch (err) {
      if (err instanceof RetentionStopped) return 'stopped';
      if (isLockNotAvailable(err)) return 'busy';
      throw err;
    }
  }
}

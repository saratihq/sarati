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
import { endedPastAge, expiredRunTree, treeKept } from './run-history';

const BATCH = 100;
const CHUNK = 1_000;
const LOCK_TIMEOUT = '2s';
const BUDGET_MS = 10 * 60_000;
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

  /** One pass, after any pass under way; it stops at `signal` or its budget, leaving every tree whole. */
  prune(signal: AbortSignal): Promise<RetentionResult> {
    const pass = this.passes.then(() => this.pass(signal));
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

  private async pass(signal: AbortSignal): Promise<RetentionResult> {
    const result: RetentionResult = { deleted: 0, forgotten: 0, heldByDbos: 0, skipped: 0 };
    const hours = this.maxAgeHours;
    if (hours <= 0) return result;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(BUDGET_MS)]);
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
      const states = await this.statesOf(batch, stop);
      for (const tree of batch) {
        if (stop.aborted) return result;
        await this.settleTree(tree, states, hours, stop, result);
        after = { at: tree.finished_at, id: tree.id };
      }
      if (batch.length < BATCH) break;
      await pause(PAUSE_MS, stop);
    }
    return result;
  }

  // Null with DBOS off: it holds nothing, so no row waits on it.
  private async statesOf(batch: Candidate[], stop: AbortSignal): Promise<Map<string, WorkflowState> | null> {
    if (batch.length === 0 || stop.aborted || !this.config.get('env', { infer: true }).dbosEnabled) {
      return null;
    }
    return this.dbos.workflowStates(batch.map((tree) => tree.id));
  }

  private async settleTree(
    tree: Candidate,
    states: Map<string, WorkflowState> | null,
    hours: number,
    stop: AbortSignal,
    result: RetentionResult,
  ): Promise<void> {
    const state = states?.get(tree.id);
    if (state === 'live') {
      result.heldByDbos++;
      return;
    }
    if (state === 'ended') {
      await this.dbos.forgetWorkflow(tree.id);
      if (!tree.deletable) result.forgotten++;
    }
    if (!tree.deletable) return;
    const outcome = await this.deleteTree(tree.id, hours, stop);
    if (outcome === 'deleted') result.deleted++;
    if (outcome === 'busy') result.skipped++;
  }

  // One tree, whole or not at all: its rows locked without waiting, the predicate asked again under the locks, then deleted in chunks.
  private async deleteTree(
    root: string,
    hours: number,
    stop: AbortSignal,
  ): Promise<'deleted' | 'busy' | 'kept' | 'stopped'> {
    try {
      return await this.dataSource.transaction(async (tx) => {
        await tx.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
        const runs = await rawQuery<{ id: string }>(
          tx,
          `WITH RECURSIVE tree AS (
             SELECT $1::varchar AS id
             UNION ALL
             SELECT c.id FROM runtime_runs c JOIN tree t ON c.parent_run_id = t.id
           )
           SELECT r.id FROM runtime_runs r WHERE r.id IN (SELECT id FROM tree) ORDER BY r.id FOR UPDATE OF r NOWAIT`,
          [root],
        );
        const [expired] = await rawQuery<{ id: string }>(
          tx,
          `SELECT r.id FROM runtime_runs r WHERE r.id = $1 AND ${expiredRunTree('r', '$2')}`,
          [root, hours],
        );
        if (!expired) return 'kept';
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

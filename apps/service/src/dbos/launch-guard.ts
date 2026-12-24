import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DBOSClient } from '@dbos-inc/dbos-sdk';
import { Pool } from 'pg';
import type { DataSource } from 'typeorm';

import { errorMessage } from '../common/error-message';
import type { EnvConfig } from '../config/env.config';
import { rawQuery } from '../database/raw-query';
import { UNFINISHED_RUNS_MAX_BYTES } from '../entitlements/run-limits';
import { HeldData } from '../runtime/held-data';
import { descendantsInFlight } from '../runtime/run-recorder.service';
import { sizeText } from '../runtime/size-text';
import { HELD_PER_RUN, heldSql, StoredStartCost } from '../runtime/stored-data';
import { UncleanEnds } from '../runtime/unclean-ends';
import { endNotResumable, LOCK_TIMEOUT_MS, noneBeforeFirstLaunch } from './recovery-guard';
import { recoveryIdentityOf, type RecoveryIdentity } from './recovery-identity';
import { RUN_PLAN_WORKFLOWS } from './run-plan-workflow';
import { systemDatabaseUrlOf } from './system-db-url';

/** What a run says whose stored start is too costly to load. */
export const START_TOO_LARGE =
  "This run couldn't go on after a restart: what it started with is nested too deeply, or in too many pieces, to load again. Run it again with less data, or data that is nested less.";

/** What a run says that was ended because a start failed and the unfinished runs together held too much to load again. */
export const TOO_MUCH_TOGETHER =
  "This run couldn't go on after a restart: the unfinished runs together held more data than the server has memory for, and this was one of the largest. Run it again, with less data if you can.";

// How much of a stored start is read at a time, in characters.
const START_PART = 1_000_000;
/** How long the service must have been up before its start counts as one that lasted. */
export const START_LASTED_MS = 60_000;
// The most a start that failed waits to say why it did.
const SAY_FAILED_MS = 5_000;

// What loading a run can end in short of ending the process: V8's own RangeErrors (a text too long, a stack too deep, no memory for a buffer), which unlike Node's for a wrong argument have no code, and Node's for a text too long.
function fromLoadingARun(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code } = err as NodeJS.ErrnoException;
  if (code === 'ERR_STRING_TOO_LONG' || (err instanceof RangeError && code === undefined)) return true;
  return fromLoadingARun(err.cause);
}

const OWN = `w.executor_id = $1 AND w.application_version = $2 AND w.name = ANY($3)`;
// One taken up again waits in DBOS's own queue until the launch.
const OWN_PENDING = `w.status IN ('PENDING', 'ENQUEUED') AND ${OWN}`;

interface PendingRun {
  id: string;
  /** The bytes its start is stored in. */
  start: number;
}

/**
 * Before DBOS launches and takes up the unfinished runs, ends the ones there is no room for: one whose start is too
 * costly to load, always; and, once a start has failed, the largest, until the rest can be held together.
 */
@Injectable()
export class LaunchGuard {
  private readonly logger = new Logger(LaunchGuard.name);
  private readonly systemUrl: string;
  private readonly identity: RecoveryIdentity;
  private readonly stepMaxBytes: number;
  private marked = false;
  private lasting?: NodeJS.Timeout;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly held: HeldData,
    private readonly ends: UncleanEnds,
    config: ConfigService<{ env: EnvConfig }, true>,
  ) {
    const env = config.get('env', { infer: true });
    this.systemUrl = systemDatabaseUrlOf(env);
    this.identity = recoveryIdentityOf(env);
    this.stepMaxBytes = env.stepOutputMaxBytes;
  }

  /** Marks this start as one that has not lasted yet, then ends the runs there is no room for. */
  async beforeLaunch(): Promise<void> {
    const failed = await this.ends.begin(LOCK_TIMEOUT_MS);
    this.marked = true;
    const pool = new Pool({
      connectionString: this.systemUrl,
      max: 1,
      application_name: 'sarati-launch-guard',
      // A held lock ends the look, and the launch goes on, rather than holding up the start.
      options: `-c lock_timeout=${LOCK_TIMEOUT_MS}`,
    });
    // An idle connection the database ends is dropped from the pool; heard here, it never ends the process.
    pool.on('error', (err) => this.logger.warn(`The launch guard lost a connection: ${errorMessage(err)}`));
    const client = await DBOSClient.create({ systemDatabaseUrl: this.systemUrl, systemDatabasePool: pool });
    try {
      await this.takeUpAgain(pool, client);
      for (const run of await this.pending(pool)) {
        if (!(await this.tooDeep(pool, run))) continue;
        const why = `its start (${sizeText(run.start)} stored) is too deep, or in too many pieces, to load again`;
        await this.end(client, run.id, START_TOO_LARGE, why);
      }
      if (failed > 0) await this.endUntilTheRestFits(pool, client, failed);
      else await this.warnIfTooMuch(pool);
    } finally {
      // The client ends the pool it was given.
      await client.destroy();
    }
  }

  /** The launch is through: once the service has been up long enough, its start no longer counts as failed. */
  launched(): void {
    this.lasting = setTimeout(() => void this.lasted(), START_LASTED_MS);
    this.lasting.unref();
  }

  /** This start is told to stop: whatever ends it now, the next one counts neither it nor what was running. */
  async toldToStop(): Promise<void> {
    await this.ends.toldToStop();
    await this.lasted();
  }

  /** This start lasted: the next one finds none that failed. */
  async lasted(): Promise<void> {
    clearTimeout(this.lasting);
    if (!this.marked) return;
    this.marked = false;
    try {
      await this.dataSource.query(
        `UPDATE instance_state SET unsettled_starts = 0 WHERE unsettled_starts <> 0`,
      );
    } catch (err) {
      this.logger.warn(`Couldn't record that this start lasted: ${errorMessage(err)}`);
    }
  }

  /** This start failed for `err`: the next one counts it, and what was running, only when loading a run can have been why. */
  async failed(err: unknown): Promise<void> {
    if (fromLoadingARun(err)) return;
    let late: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((resolve) => (late = setTimeout(resolve, SAY_FAILED_MS)));
    await Promise.race([this.toldToStop(), enough]);
    clearTimeout(late);
  }

  private get own(): unknown[] {
    return [this.identity.executorId, this.identity.applicationVersion, [...RUN_PLAN_WORKFLOWS]];
  }

  // The runs an earlier version let DBOS give up after 101 starts, but for one whose row has ended: that is retention's to delete, and nothing may take it up in between.
  private async takeUpAgain(pool: Pool, client: DBOSClient): Promise<void> {
    const givenUp = await pool
      .query<{ id: string }>(
        `SELECT w.workflow_uuid AS id FROM dbos.workflow_status w
          WHERE w.status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' AND ${OWN}`,
        this.own,
      )
      .then(({ rows }) => rows.map(({ id }) => id), noneBeforeFirstLaunch);
    if (givenUp.length === 0) return;
    const unfinished = await rawQuery<{ id: string }>(
      this.dataSource.manager,
      `SELECT id FROM runtime_runs WHERE id = ANY($1) AND status IN ('running', 'waiting')`,
      [givenUp],
    );
    for (const { id } of unfinished) {
      try {
        await client.resumeWorkflow(id);
        this.logger.log(`Run ${id} goes on: an earlier version had given it up after 101 starts`);
      } catch (err) {
        this.logger.warn(
          `Couldn't take up run ${id}, which an earlier version had given up: ${errorMessage(err)}`,
        );
      }
    }
  }

  private pending(pool: Pool): Promise<PendingRun[]> {
    return pool
      .query<PendingRun>(
        `SELECT w.workflow_uuid AS id, coalesce(octet_length(w.inputs), 0) AS start
           FROM dbos.workflow_status w WHERE ${OWN_PENDING}`,
        this.own,
      )
      .then(({ rows }) => rows, noneBeforeFirstLaunch);
  }

  // By their number and their bytes alone, which Postgres knows without reading them: the least they hold once loaded.
  private async warnIfTooMuch(pool: Pool): Promise<void> {
    const rows = await pool
      .query<{ runs: number; bytes: string }>(
        `SELECT count(*)::int AS runs,
                coalesce(sum(${HELD_PER_RUN} + 2 * octet_length(w.inputs)::bigint + coalesce((SELECT sum(octet_length(o.output))
                  FROM dbos.operation_outputs o WHERE o.workflow_uuid = w.workflow_uuid), 0)), 0) AS bytes
           FROM dbos.workflow_status w WHERE ${OWN_PENDING}`,
        this.own,
      )
      .then((result) => result.rows, noneBeforeFirstLaunch);
    const [held] = rows;
    if (!held || Number(held.bytes) <= 2 * this.held.max) return;
    this.logger.warn(
      `The ${held.runs} unfinished runs hold at least ${sizeText(Number(held.bytes))}, more than the ${sizeText(2 * this.held.max)} this server is sure to have room for. If it stops for lack of memory, the next start ends the largest of them: give it more memory to keep them all, or finish or cancel some`,
    );
  }

  // The count can be half of what a run holds, so after a second failed start in a row half as much may stay; never less, so a start that fails for another reason ends no more.
  private async endUntilTheRestFits(pool: Pool, client: DBOSClient, failed: number): Promise<void> {
    const max = failed > 1 ? this.held.max : 2 * this.held.max;
    if (max === Infinity) return;
    const { rows } = await pool.query<{ id: string; size: string }>(
      `SELECT w.workflow_uuid AS id,
              ${HELD_PER_RUN} + ${heldSql('w.inputs', 2)} + coalesce((SELECT sum(${heldSql('o.output', 1)}) FROM dbos.operation_outputs o
                WHERE o.workflow_uuid = w.workflow_uuid AND o.output IS NOT NULL), 0) AS size
         FROM dbos.workflow_status w WHERE ${OWN_PENDING} ORDER BY size DESC, id`,
      this.own,
    );
    let together = rows.reduce((sum, { size }) => sum + Number(size), 0);
    for (const { id, size } of rows) {
      if (together <= max) return;
      await this.end(
        client,
        id,
        TOO_MUCH_TOGETHER,
        `the last start failed, and the unfinished runs hold about ${sizeText(together)} together, more than the ${sizeText(max)} there is room for; this one holds about ${sizeText(Number(size))}. Start the server with more memory, or raise ${UNFINISHED_RUNS_MAX_BYTES}, to keep such runs`,
      );
      together -= Number(size);
    }
  }

  // Its rows first, then those of the runs it called: a stop in between leaves the rest to the next start.
  private async end(client: DBOSClient, id: string, message: string, why: string): Promise<void> {
    await this.endRows(id, message);
    for (const called of await descendantsInFlight(this.dataSource.manager, id)) {
      await this.endRows(called, message);
    }
    await client.cancelWorkflow(id);
    this.logger.warn(`Run ${id} was ended before the launch: ${why}`);
  }

  private async endRows(id: string, message: string): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      await em.query(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`);
      return endNotResumable(em, id, message);
    });
  }

  // Reads the text a part at a time and parses none of it.
  private async tooDeep(pool: Pool, { id, start }: PendingRun): Promise<boolean> {
    const cost = new StoredStartCost(this.stepMaxBytes);
    if (!cost.couldExceed(start)) return false;
    for (let from = 1; ; from += START_PART) {
      const { rows } = await pool.query<{ part: string }>(
        `SELECT substr(inputs, $2, $3) AS part FROM dbos.workflow_status WHERE workflow_uuid = $1`,
        [id, from, START_PART],
      );
      const part = rows[0]?.part;
      if (!part) return false;
      if (cost.exceedsWith(part)) return true;
    }
  }
}

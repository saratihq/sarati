import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import type { EnvConfig } from '../config/env.config';
import { storedAccount } from '../connections/account-identity';
import { WAITING_EVENTS_LOCK_SPACE } from '../database/advisory-lock-spaces';
import { RuntimeTriggerActivationEntity } from '../database/entities/runtime-trigger-activation.entity';
import { newId, now } from '../database/ids';
import { rawMutate, rawMutateReturning, rawQuery } from '../database/raw-query';
import { deepEqual } from '../ir/models';
import { sizeText } from '../runtime/size-text';
import {
  THROWN_AWAY_KEY,
  type ThrownAway,
  TURNED_AWAY_KEY,
  type TurnedAway,
  type WaitingEvents,
} from './activation-health';
import { ADMISSION_EPOCH_KEY, DbActivationStore } from './activation-store';
import { actualOf } from './canvas/activation-row';
import { applyFinished } from './canvas/trigger-activation';

/** The most events that wait for one trigger. */
const MAX_WAITING_PER_TRIGGER = 100;
/** The most bytes the events waiting in one workspace hold together. */
const MAX_WAITING_BYTES = 20 * 1024 * 1024;
/** The longest an event waits. */
const LONGEST_WAIT_HOURS = 24;
const HOUR_MS = 3_600_000;
/** Events turned away this long after the last ones are told of as a new stretch. */
const TURNED_AWAY_GAP_MS = HOUR_MS;

/** The `code` of an event's refusal that nothing could be stored for either. */
const NO_ROOM_TO_WAIT = 'no_room_to_wait';

/** What an app sent, under the id its run will have. */
export interface AppEvent {
  runId: string;
  payload: unknown;
}

/** An event that waits, but for what it holds, which is read only as it starts. */
export interface WaitingEvent {
  /** Its place among all that wait: a later one has a higher number. */
  seq: number;
  runId: string;
  activationId: string;
  epoch: string | null;
  receivedAt: Date;
  /** When its start was begun and not seen to end, and as whose account. */
  startingAt: Date | null;
  startingAs: string | null;
}

/** What an activation listens to and as whom: what its waiting events were sent for. */
export type Listening = Pick<
  RuntimeTriggerActivationEntity,
  'kind' | 'triggerType' | 'props' | 'connectionId' | 'keyRevision'
>;

interface EventRow {
  seq: number;
  run_id: string;
  activation_id: string;
  epoch: string | null;
  received_at: Date;
  starting_at: Date | null;
  starting_as: string | null;
}

const EVENT_COLUMNS =
  'w.seq::float8 AS seq, w.run_id, w.activation_id, w.epoch, w.received_at, w.starting_at, w.starting_as';

/** Whether `err` refuses an event for a while only: its workspace has no room for the run, nor may more events wait. */
export function isRoomToWaitRefusal(err: unknown): err is DomainError {
  return err instanceof DomainError && err.details?.code === NO_ROOM_TO_WAIT;
}

/** The events apps sent while a workspace had no room for their runs (`trigger_waiting_events`): stored, started in turn, and given up after a day (constitution row 23). */
@Injectable()
export class WaitingEventsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  /** Whether events may wait here: only where the check that starts them runs. */
  get on(): boolean {
    const env = this.config.get('env', { infer: true });
    return env.triggerPollIntervalSeconds > 0 && env.pgBossEnabled;
  }

  /** How long an event may wait: a day, or as long as runs are kept where that is shorter. */
  get longestHours(): number {
    const kept = this.config.get('env', { infer: true }).runHistoryMaxAgeHours;
    return kept > 0 ? Math.min(kept, LONGEST_WAIT_HOURS) : LONGEST_WAIT_HOURS;
  }

  /** Whether any event waits for the activation. */
  async any(activationId: string): Promise<boolean> {
    const rows = await rawQuery(
      this.dataSource.manager,
      `SELECT 1 FROM trigger_waiting_events WHERE activation_id = $1 LIMIT 1`,
      [activationId],
    );
    return rows.length > 0;
  }

  /**
   * Stores `events` for the trigger `loaded` was read as, behind those that wait, and with them whatever `alongside` writes; all or nothing.
   * Answers false, storing nothing, where the trigger isn't that one any more; throws where no more may wait. `epoch` is the set-up the events were read under, where that matters.
   */
  async store(
    loaded: RuntimeTriggerActivationEntity,
    events: readonly AppEvent[],
    epoch: string | null = null,
    alongside: (store: DbActivationStore) => Promise<void> = () => Promise.resolve(),
  ): Promise<boolean> {
    return this.dataSource.transaction(async (tx) => {
      const row = await lockActivation(tx, loaded.id);
      if (!row || !sameLive(row, loaded)) return false;
      const store = new DbActivationStore(tx, row.id);
      const current = await store.admissionEpoch();
      if (epoch !== null && epoch !== current) return false;
      const stored = events.map(({ runId, payload }) => {
        const event = JSON.stringify(payload ?? null);
        return { runId, event, bytes: Buffer.byteLength(event) };
      });
      await assertMayWait(tx, row, stored);
      for (const { runId, event, bytes } of stored) {
        await tx.query(
          `INSERT INTO trigger_waiting_events (run_id, activation_id, connection_id, epoch, event, bytes)
           VALUES ($1, $2, $3, $4, CAST($5 AS json), $6) ON CONFLICT (run_id) DO NOTHING`,
          [runId, row.id, row.connectionId, current, event, bytes],
        );
      }
      await alongside(store);
      return true;
    });
  }

  /** Notes on the activation that an event was turned away, since when that goes on. */
  async noteTurnedAway(activationId: string, at: Date = now()): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      if (!(await lockActivation(tx, activationId))) return;
      const store = new DbActivationStore(tx, activationId);
      const before = await store.get<TurnedAway>(TURNED_AWAY_KEY);
      const goesOn = before && at.getTime() - Date.parse(before.last) <= TURNED_AWAY_GAP_MS;
      const last = at.toISOString();
      await store.put<TurnedAway>(TURNED_AWAY_KEY, { since: goesOn ? before.since : last, last });
    });
  }

  /** The workspaces events wait in, each with the place of the last one there. */
  async workspaces(): Promise<Array<{ orgId: string; last: number }>> {
    const rows = await rawQuery<{ org_id: string; last: number }>(
      this.dataSource.manager,
      `SELECT e.org_id, max(w.seq)::float8 AS last FROM trigger_waiting_events w
         JOIN runtime_trigger_activations a ON a.id = w.activation_id JOIN environments e ON e.id = a.environment_id
        GROUP BY e.org_id`,
    );
    return rows.map((row) => ({ orgId: row.org_id, last: row.last }));
  }

  /** The first event of the workspace that came after `since`, but for those of the activations `passedOver`. */
  async oldestOf(
    workspace: string,
    since: Date,
    passedOver: ReadonlySet<string>,
  ): Promise<WaitingEvent | null> {
    const [row] = await rawQuery<EventRow>(
      this.dataSource.manager,
      `SELECT ${EVENT_COLUMNS} FROM trigger_waiting_events w
         JOIN runtime_trigger_activations a ON a.id = w.activation_id JOIN environments e ON e.id = a.environment_id
        WHERE e.org_id = $1 AND w.received_at > $2 AND NOT w.activation_id = ANY($3::uuid[]) ORDER BY w.seq LIMIT 1`,
      [workspace, since, [...passedOver]],
    );
    return row ? eventOf(row) : null;
  }

  /** The events that came at `before` or earlier, the first first. */
  async cameBefore(before: Date, limit: number): Promise<WaitingEvent[]> {
    const rows = await rawQuery<EventRow>(
      this.dataSource.manager,
      `SELECT ${EVENT_COLUMNS} FROM trigger_waiting_events w WHERE w.received_at <= $1 ORDER BY w.seq LIMIT ${limit}`,
      [before],
    );
    return rows.map(eventOf);
  }

  /** Marks the event as being started as `owner`, and answers what the app sent; null once it is gone. */
  async mark(runId: string, owner: string): Promise<{ payload: unknown } | null> {
    const [row] = await rawMutateReturning<{ event: unknown }>(
      this.dataSource.manager,
      `UPDATE trigger_waiting_events SET starting_at = now(), starting_as = $2 WHERE run_id = $1 RETURNING event`,
      [runId, owner || null],
    );
    return row ? { payload: row.event } : null;
  }

  /** Takes the mark off again of an event whose run was refused before it was recorded. */
  async unmark(runId: string): Promise<void> {
    await rawMutate(
      this.dataSource.manager,
      `UPDATE trigger_waiting_events SET starting_at = NULL, starting_as = NULL WHERE run_id = $1`,
      [runId],
    );
  }

  async remove(runId: string): Promise<void> {
    await rawMutate(this.dataSource.manager, `DELETE FROM trigger_waiting_events WHERE run_id = $1`, [runId]);
  }

  /** Throws away what waits for the activation under another set-up than its present one, and says so on it. */
  async throwAwayStale(activationId: string): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      if (!(await lockActivation(tx, activationId))) return;
      const thrown = await deleteStale(tx, activationId, false);
      if (thrown > 0) await noteThrownAway(tx, activationId, thrown);
    });
  }

  /** How many events wait for each of the activations, and since when. */
  async counted(activationIds: readonly string[]): Promise<Map<string, WaitingEvents>> {
    const rows = await rawQuery<{ activation_id: string; count: number; since: Date }>(
      this.dataSource.manager,
      `SELECT activation_id, count(*)::int AS count, min(received_at) AS since FROM trigger_waiting_events
        WHERE activation_id = ANY($1::uuid[]) GROUP BY activation_id`,
      [activationIds],
    );
    return new Map(
      rows.map((row) => [row.activation_id, { count: row.count, since: row.since.toISOString() }]),
    );
  }
}

/**
 * As the activation, whose row `tx` holds, is about to be set up anew: decides once whether what waits for it stays, which it does where the
 * trigger listens to the same as `before` with the same account. What stays has no set-up until {@link beginSetUp} gives it the new one.
 */
export async function keepOrThrowAway(
  tx: EntityManager,
  activationId: string,
  before: Listening,
  after: Listening,
): Promise<void> {
  const store = new DbActivationStore(tx, activationId);
  if (await listensToTheSame(tx, before, after)) {
    const stale = await deleteStale(tx, activationId, true);
    if (stale > 0) await noteThrownAway(tx, activationId, stale);
    await tx.query(`UPDATE trigger_waiting_events SET epoch = NULL WHERE activation_id = $1`, [activationId]);
    return;
  }
  const thrown = neverStarted(
    await rawMutateReturning<Deleted>(
      tx,
      `DELETE FROM trigger_waiting_events WHERE activation_id = $1 RETURNING starting_at`,
      [activationId],
    ),
  );
  await store.delete(TURNED_AWAY_KEY);
  await store.delete(THROWN_AWAY_KEY);
  if (thrown > 0) await noteThrownAway(tx, activationId, thrown);
}

/** Gives the activation a new set-up number before its app is told of it, and what still waits for it that number and the connection it now listens with. */
export async function beginSetUp(
  dataSource: DataSource,
  activationId: string,
  connectionId: string | null,
): Promise<void> {
  await dataSource.transaction(async (tx) => {
    if (!(await lockActivation(tx, activationId))) return;
    const epoch = await new DbActivationStore(tx, activationId).put(ADMISSION_EPOCH_KEY, newId());
    await tx.query(
      `UPDATE trigger_waiting_events SET epoch = $2, connection_id = $3 WHERE activation_id = $1 AND epoch IS NULL`,
      [activationId, epoch, connectionId],
    );
  });
}

/** Locks the activation's row, which orders what is stored for it with what changes it, and answers it as it is. */
export function lockActivation(
  tx: EntityManager,
  activationId: string,
): Promise<RuntimeTriggerActivationEntity | null> {
  return tx.findOne(RuntimeTriggerActivationEntity, {
    where: { id: activationId },
    lock: { mode: 'pessimistic_write' },
  });
}

function sameLive(row: RuntimeTriggerActivationEntity, loaded: RuntimeTriggerActivationEntity): boolean {
  return (
    !row.paused &&
    applyFinished(actualOf(row)) &&
    row.triggerType === loaded.triggerType &&
    row.connectionId === loaded.connectionId &&
    row.composioTriggerInstanceId === loaded.composioTriggerInstanceId &&
    deepEqual(row.props, loaded.props) &&
    deepEqual(row.materialized, loaded.materialized)
  );
}

async function assertMayWait(
  tx: EntityManager,
  row: RuntimeTriggerActivationEntity,
  events: ReadonlyArray<{ runId: string; bytes: number }>,
): Promise<void> {
  const [place] = await rawQuery<{ org_id: string }>(tx, `SELECT org_id FROM environments WHERE id = $1`, [
    row.environmentId,
  ]);
  if (!place) throw new Error(`activation ${row.id} has no environment`);
  await tx.query(`SELECT pg_advisory_xact_lock($1, hashtext($2::text))`, [
    WAITING_EVENTS_LOCK_SPACE,
    place.org_id,
  ]);
  const [held] = await rawQuery<{ count: number; bytes: number; known: string[] }>(
    tx,
    `SELECT (count(*) FILTER (WHERE w.activation_id = $1))::int AS count, COALESCE(sum(w.bytes), 0)::float8 AS bytes,
            COALESCE(array_agg(w.run_id::text) FILTER (WHERE w.run_id = ANY($3::uuid[])), '{}') AS known
       FROM trigger_waiting_events w
       JOIN runtime_trigger_activations a ON a.id = w.activation_id JOIN environments e ON e.id = a.environment_id
      WHERE e.org_id = $2`,
    [row.id, place.org_id, events.map((event) => event.runId)],
  );
  const added = events.filter((event) => !held!.known.includes(event.runId));
  if (added.length === 0) return;
  if (held!.count + added.length > MAX_WAITING_PER_TRIGGER)
    throw noRoomToWait(
      `This trigger has no room for this event: ${held!.count} already wait for other runs to finish, and at most ${MAX_WAITING_PER_TRIGGER} may.`,
    );
  if (held!.bytes + added.reduce((sum, event) => sum + event.bytes, 0) > MAX_WAITING_BYTES)
    throw noRoomToWait(
      `This workspace has no room for this event: those that wait for other runs to finish may hold ${sizeText(MAX_WAITING_BYTES)} together.`,
    );
}

function noRoomToWait(message: string): DomainError {
  return new DomainError(`${message} Send it again later.`, 429, {
    code: NO_ROOM_TO_WAIT,
    retry_after_s: 60,
  });
}

/** The refusal of an event for a trigger that is being changed, so whether it may wait can't be told yet. */
export function beingChanged(): DomainError {
  return new DomainError('This trigger is being changed. Send the event again shortly.', 429, {
    code: NO_ROOM_TO_WAIT,
    retry_after_s: 10,
  });
}

// The same trigger with the same settings, and the same account: that connection, unless a key of another account took its place since, or one whose app gave the same account for both.
async function listensToTheSame(tx: EntityManager, before: Listening, after: Listening): Promise<boolean> {
  if (before.kind !== after.kind || before.triggerType !== after.triggerType) return false;
  if (!deepEqual(before.props ?? {}, after.props ?? {})) return false;
  if (!before.connectionId || !after.connectionId) return before.connectionId === after.connectionId;
  const rows = await rawQuery<{ id: string; provider: string; account: unknown; account_revision: number }>(
    tx,
    `SELECT id, provider, account, account_revision FROM connections WHERE id = ANY($1::uuid[])`,
    [[before.connectionId, after.connectionId]],
  );
  const was = rows.find((row) => row.id === before.connectionId);
  if (was && before.keyRevision < was.account_revision) return false;
  if (before.connectionId === after.connectionId) return true;
  const [one, other] = rows.map((row) => ({ app: row.provider, account: storedAccount(row.account) }));
  // An app that names only the workspace, as Slack does, doesn't say whose account it is.
  if (one?.account?.subject !== 'user' || other?.account?.subject !== 'user') return false;
  return one.app === other.app && one.account.id !== null && one.account.id === other.account.id;
}

// What came under another set-up than the present one; `exceptKept` spares what a set-up that never began had already kept.
async function deleteStale(tx: EntityManager, activationId: string, exceptKept: boolean): Promise<number> {
  const deleted = await rawMutateReturning<Deleted>(
    tx,
    `DELETE FROM trigger_waiting_events w WHERE w.activation_id = $1 AND NOT (w.epoch IS NULL AND $3) AND COALESCE(w.epoch, '') IS DISTINCT FROM
       (SELECT s.value #>> '{}' FROM runtime_activation_store s WHERE s.activation_id = $1 AND s.key = $2)
     RETURNING w.starting_at`,
    [activationId, ADMISSION_EPOCH_KEY, exceptKept],
  );
  return neverStarted(deleted);
}

type Deleted = Pick<EventRow, 'starting_at'>;

// How many of the events had no start begun: one that had may have run, so it isn't told of as thrown away.
function neverStarted(deleted: readonly Deleted[]): number {
  return deleted.filter((event) => event.starting_at === null).length;
}

async function noteThrownAway(tx: EntityManager, activationId: string, count: number): Promise<void> {
  await new DbActivationStore(tx, activationId).put<ThrownAway>(THROWN_AWAY_KEY, {
    at: now().toISOString(),
    count,
  });
}

function eventOf(row: EventRow): WaitingEvent {
  return {
    seq: row.seq,
    runId: row.run_id,
    activationId: row.activation_id,
    epoch: row.epoch,
    receivedAt: row.received_at,
    startingAt: row.starting_at,
    startingAs: row.starting_as,
  };
}

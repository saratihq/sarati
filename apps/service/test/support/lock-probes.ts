import type { INestApplication } from '@nestjs/common';
import type { Client } from 'pg';
import { EntityManager } from 'typeorm';
import { PostgresQueryRunner } from 'typeorm/driver/postgres/PostgresQueryRunner';

import { EventsService, type DomainEventInput } from '../../src/events/events.service';
import type { RunRecorderService } from '../../src/runtime/run-recorder.service';

/** A promise and the function that settles it. */
export interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

export function deferred(): Deferred {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What `work` settles to, or `late` if `ms` pass first; its timer is cleared either way, so none outlives the race. */
export async function orAfter<T, L>(work: PromiseLike<T>, ms: number, late: L): Promise<T | L> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<L>((resolve) => (timer = setTimeout(resolve, ms, late)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** A hold on a request at one point, until it is released or restored. */
export interface Hold {
  arrived: Promise<void>;
  release: () => void;
  restore: () => void;
}

/** Resolves once `arrived` does; rejects, naming `what`, if `ms` pass first. */
export function reached(arrived: Promise<void>, what: string, ms = 5_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} never reached its hold`)), ms);
    void arrived.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** `hold`, its arrival bounded as `reached` bounds it, timed from when it is awaited. */
export const bounded = (hold: Hold, what: string): Hold => ({
  ...hold,
  get arrived() {
    return reached(hold.arrived, what);
  },
});

/** A hold on a wait's resume; `failed` says whether its transaction was made to fail. */
export interface ResumeHold extends Hold {
  failed: () => boolean;
}

/**
 * Holds the first resume a wait records that `match` accepts until it is released or restored.
 * Given `failing`, that resume's transaction then fails as a lost connection would, and the resume logs it.
 */
export function holdResume(
  recorder: RunRecorderService,
  {
    match = () => true,
    failing,
  }: { match?: (scopedRunId: string, stepKey: string) => boolean; failing?: EntityManager } = {},
): ResumeHold {
  const record = recorder.stepResumed.bind(recorder);
  const arrived = deferred();
  const released = deferred();
  let held = false;
  let failed = false;
  const spy = jest
    .spyOn(recorder, 'stepResumed')
    .mockImplementation(async (scopedRunId, stepKey, answered) => {
      if (held || !match(scopedRunId, stepKey)) return record(scopedRunId, stepKey, answered);
      held = true;
      arrived.resolve();
      await released.promise;
      if (!failing) return record(scopedRunId, stepKey, answered);
      const lost = jest.spyOn(failing, 'transaction').mockImplementationOnce(() => {
        failed = true;
        return Promise.reject(new Error('Connection terminated unexpectedly'));
      });
      try {
        return await record(scopedRunId, stepKey, answered);
      } finally {
        lost.mockRestore();
      }
    });
  return {
    arrived: arrived.promise,
    release: released.resolve,
    restore: () => {
      released.resolve();
      spy.mockRestore();
    },
    failed: () => failed,
  };
}

/** The pids of the backends waiting on a lock (one `behind` holds, if given) in a statement matching `sql`, its text read in a snapshot before the wait and the statement still running in one after; throws if none within `withinMs`. */
export async function waitingIn(
  db: Client,
  sql: RegExp,
  { behind, withinMs = 5_000 }: { behind?: number; withinMs?: number } = {},
): Promise<number[]> {
  const deadline = Date.now() + withinMs;
  for (;;) {
    const { rows } = await db.query<{ pid: number; query: string; started: string }>(
      `SELECT pid, query, query_start::text AS started FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock'
          AND ($1::int IS NULL OR $1::int = ANY(pg_blocking_pids(pid)))`,
      [behind ?? null],
    );
    const seen = rows.filter((row) => sql.test(row.query));
    // A client in a transaction keeps one snapshot until it is cleared.
    await db.query('SELECT pg_stat_clear_snapshot()');
    if (seen.length > 0) {
      const { rows: still } = await db.query<{ pid: number }>(
        `SELECT a.pid FROM pg_stat_activity a
           JOIN unnest($1::int[], $2::timestamptz[]) AS seen(pid, started) ON a.pid = seen.pid AND a.query_start = seen.started
          WHERE a.state = 'active'`,
        [seen.map((row) => row.pid), seen.map((row) => row.started)],
      );
      if (still.length > 0) return still.map((row) => row.pid);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `nothing waited on a lock in ${String(sql)}${behind === undefined ? '' : ` behind backend ${behind}`}`,
      );
    }
    await pause(25);
  }
}

/** Holds on a suite's requests and reads of its database's locks, each read from the app and client when it runs. */
export interface LockProbes {
  /** Holds each transaction that emits `type`, just before or just after that emit, the nth until `release(n)` or `restore()`. */
  gateEmits: (
    type: string,
    at?: 'before' | 'after',
  ) => {
    arrived: (n: number) => Promise<void>;
    release: (n: number) => void;
    restore: () => void;
  };
  /** Holds the first query whose SQL matches `sql`, just before or just after it runs. */
  holdQuery: (sql: RegExp, at?: 'before' | 'after') => Hold;
  /** Resolves once `count` backends of the database wait on a lock, or `until` has settled; throws after `tries` reads 25 ms apart (five seconds). */
  lockWaiters: (count: number, opts?: { tries?: number; until?: Promise<unknown> }) => Promise<void>;
  /** The pid of the backend whose transaction first runs a query matching `sql` with `param` as its first parameter, read on that connection just before the query; throws if none has within five seconds. */
  backendOf: (sql: RegExp, param: unknown) => Promise<number>;
  /** The tables of the rows backend `pid` waits on, once it waits on a lock; throws after 200 reads 25 ms apart (five seconds). */
  rowWaitsOf: (pid: number) => Promise<string[]>;
  /** The pid of the connection running the first query matching `sql` whose parameters `accepts`, once that query, still running, waits on a lock backend `holder` holds; throws if it ends first, is not sent within five seconds, or is not held within 200 reads 25 ms apart. */
  queuedBehind: (sql: RegExp, accepts: (params: unknown[]) => boolean, holder: number) => Promise<number>;
  /** The database's deadlock count. */
  deadlocks: () => Promise<number>;
  /** The deadlocks since `before`, read 1.5 s on: Postgres 14 counts one at once, 15+ as the deadlocked backend idles (it waited deadlock_timeout, past the second 15+ keeps between reports), or up to 10 s later if another backend is reporting at that instant. */
  deadlocksSince: (before: number) => Promise<number>;
}

export function lockProbes(app: () => INestApplication, db: () => Client): LockProbes {
  const deadlocks = async (): Promise<number> => {
    const { rows } = await db().query<{ deadlocks: string }>(
      `SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`,
    );
    return Number(rows[0]!.deadlocks);
  };

  const deadlocksSince = async (before: number): Promise<number> => {
    await pause(1_500);
    return (await deadlocks()) - before;
  };

  const lockWaiters: LockProbes['lockWaiters'] = async (count, { tries = 200, until } = {}) => {
    let settled = false;
    void until?.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (let i = 0; i < tries && !settled; i++) {
      const { rows } = await db().query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows.length >= count) return;
      await pause(25);
    }
    if (!settled) throw new Error(`never saw ${count} lock waiter(s)`);
  };

  const backendOf: LockProbes['backendOf'] = async (sql, param) => {
    const query = EntityManager.prototype.query;
    let found: (pid: number) => void = () => undefined;
    const pid = new Promise<number>((resolve) => (found = resolve));
    let seen = false;
    const spy = jest.spyOn(EntityManager.prototype, 'query').mockImplementation(async function (
      this: EntityManager,
      text: string,
      params?: Parameters<EntityManager['query']>[1],
    ) {
      if (!seen && sql.test(text) && Array.isArray(params) && params[0] === param) {
        seen = true;
        const [row] = (await query.call(this, 'SELECT pg_backend_pid() AS pid')) as Array<{ pid: number }>;
        found(row!.pid);
      }
      return query.call(this, text, params);
    });
    try {
      const read = await orAfter(pid, 5_000, null);
      if (read === null) throw new Error(`no transaction ran ${String(sql)} for ${String(param)}`);
      return read;
    } finally {
      spy.mockRestore();
    }
  };

  const rowWaitsOf: LockProbes['rowWaitsOf'] = async (pid) => {
    for (let i = 0; i < 200; i++) {
      const { rows } = await db().query<{ tables: string[] }>(
        `SELECT ARRAY(SELECT l.relation::regclass::text FROM pg_locks l
                       WHERE l.pid = a.pid AND l.locktype = 'tuple' ORDER BY 1) AS tables
           FROM pg_stat_activity a WHERE a.pid = $1 AND a.wait_event_type = 'Lock'`,
        [pid],
      );
      if (rows[0]) return rows[0].tables;
      await pause(25);
    }
    throw new Error(`backend ${pid} never waited on a lock`);
  };

  const queuedBehind: LockProbes['queuedBehind'] = async (sql, accepts, holder) => {
    const query = PostgresQueryRunner.prototype.query;
    let sent: (pid: number) => void = () => undefined;
    const backend = new Promise<number>((resolve) => (sent = resolve));
    let seen = false;
    let ended = false;
    const spy = jest.spyOn(PostgresQueryRunner.prototype, 'query').mockImplementation(async function (
      this: PostgresQueryRunner,
      text: string,
      params?: Parameters<PostgresQueryRunner['query']>[1],
      structured?: boolean,
    ) {
      if (seen || !sql.test(text) || !Array.isArray(params) || !accepts(params)) {
        return query.call(this, text, params, structured);
      }
      seen = true;
      sent(((await this.connect()) as { processID: number }).processID);
      try {
        return await query.call(this, text, params, structured);
      } finally {
        ended = true;
      }
    });
    try {
      const pid = await orAfter(backend, 5_000, null);
      if (pid === null) throw new Error(`no connection ran ${String(sql)} with the parameters asked for`);
      for (let i = 0; i < 200 && !ended; i++) {
        const { rows } = await db().query<{ held: boolean }>(
          `SELECT $2::int = ANY(pg_blocking_pids($1)) AS held`,
          [pid, holder],
        );
        // Still running once the read is back, so the statement it found held is this one.
        if (rows[0]!.held && !ended) return pid;
        await pause(25);
      }
      throw new Error(
        `${String(sql)} ${ended ? 'ended' : 'never waited'} without queuing behind backend ${holder}`,
      );
    } finally {
      spy.mockRestore();
    }
  };

  const gateEmits: LockProbes['gateEmits'] = (type, at = 'before') => {
    const events = app().get(EventsService);
    const emit = events.emit.bind(events);
    const gates: Array<{ arrived: Deferred; released: Deferred }> = [];
    const nth = (n: number): { arrived: Deferred; released: Deferred } =>
      (gates[n] ??= { arrived: deferred(), released: deferred() });
    let seen = 0;
    const spy = jest.spyOn(events, 'emit').mockImplementation(async (em, event: DomainEventInput) => {
      if (event.type !== type) return emit(em, event);
      const gate = nth(seen++);
      if (at === 'after') await emit(em, event);
      gate.arrived.resolve();
      await gate.released.promise;
      if (at === 'before') await emit(em, event);
    });
    return {
      arrived: (n) => nth(n).arrived.promise,
      release: (n) => nth(n).released.resolve(),
      restore: () => {
        for (const gate of gates) gate.released.resolve();
        spy.mockRestore();
      },
    };
  };

  const holdQuery: LockProbes['holdQuery'] = (sql, at = 'before') => {
    const query = EntityManager.prototype.query;
    const arrived = deferred();
    const released = deferred();
    let held = false;
    const spy = jest.spyOn(EntityManager.prototype, 'query').mockImplementation(async function (
      this: EntityManager,
      text: string,
      params?: Parameters<EntityManager['query']>[1],
    ) {
      if (held || !sql.test(text)) return query.call(this, text, params);
      held = true;
      const result: unknown = at === 'after' ? await query.call(this, text, params) : undefined;
      arrived.resolve();
      await released.promise;
      return at === 'after' ? result : query.call(this, text, params);
    });
    return {
      arrived: arrived.promise,
      release: released.resolve,
      restore: () => {
        released.resolve();
        spy.mockRestore();
      },
    };
  };

  return {
    gateEmits,
    holdQuery,
    lockWaiters,
    backendOf,
    rowWaitsOf,
    queuedBehind,
    deadlocks,
    deadlocksSince,
  };
}

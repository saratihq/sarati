import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { Inject, Injectable, Logger, Optional, type OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';

import { settlesWithin, ShutdownDeadline } from '../common/shutdown-deadline';
import { wholeJson } from '../common/whole-json';
import type { SequencedComposerEvent } from './protocol';
import { SDK_HOME, transcriptsIn } from './sdk-home';

/**
 * Durable composer threads (Postgres). A thread is the ONE conversation a
 * user has per workflow, or per unsaved one: workflow_id NULL, draft_id the
 * draft in their browser, or NULL as in the one such thread from before
 * drafts had an id. The schema lives in workflow-service
 * (`007_composer_threads.sql`, `093_template_and_draft_chat.sql`); this store
 * is its only reader/writer.
 *
 * Fail-soft by design: no DATABASE_URL → memory-only, exactly the pre-thread
 * behavior. Event writes are async write-through — a failed insert logs and
 * never breaks the live stream (the in-memory session stays the hot path).
 */

/** Provided by ComposerModule: a pg Pool when DATABASE_URL is set, else null. */
export const THREAD_PG_POOL = Symbol('THREAD_PG_POOL');

/** What a thread is about: a workflow, or one that isn't saved yet, by its draft. */
export interface ThreadSubject {
  workflowId: string | null;
  /** Of an unsaved workflow; null for one from before drafts had an id. */
  draftId: string | null;
}

export interface ThreadRecord {
  id: string;
  userKey: string;
  workflowId: string | null;
  sdkSessionId: string | null;
  lastSeq: number;
}

interface ThreadRow {
  id: string;
  user_key: string;
  workflow_id: string | null;
  sdk_session_id: string | null;
  last_seq: number;
}

const THREAD_COLUMNS = 'id, user_key, workflow_id, sdk_session_id, last_seq';

function toRecord(row: ThreadRow): ThreadRecord {
  return {
    id: row.id,
    userKey: row.user_key,
    workflowId: row.workflow_id,
    sdkSessionId: row.sdk_session_id,
    lastSeq: row.last_seq,
  };
}

@Injectable()
export class ThreadStore implements OnApplicationShutdown {
  private readonly logger = new Logger(ThreadStore.name);
  private readonly pool: Pool | null;
  /** Per-thread write chain: events arrive in the database in emit order. */
  private readonly chains = new Map<string, Promise<void>>();

  private readonly transcripts: string;

  constructor(
    @Optional() @Inject(THREAD_PG_POOL) pool: Pool | null | undefined,
    @Inject(SDK_HOME) sdkHome: string,
    private readonly deadline: ShutdownDeadline,
  ) {
    this.pool = pool ?? null;
    this.transcripts = transcriptsIn(sdkHome);
    if (!this.pool) {
      this.logger.warn(
        'DATABASE_URL is not set — composer threads are memory-only (no durable transcripts).',
      );
    }
  }

  get enabled(): boolean {
    return this.pool !== null;
  }

  /** The user's thread about `subject`; null while nobody has written in it. */
  async find(userKey: string, subject: ThreadSubject): Promise<ThreadRecord | null> {
    return this.select(this.mustPool(), userKey, subject);
  }

  /** Find-or-create the user's thread about `subject`. */
  async resolve(userKey: string, subject: ThreadSubject): Promise<ThreadRecord> {
    const pool = this.mustPool();
    const found = await this.select(pool, userKey, subject);
    if (found) return found;
    const inserted = await pool.query<ThreadRow>(
      `INSERT INTO composer_threads (user_key, workflow_id, draft_id) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING
       RETURNING ${THREAD_COLUMNS}`,
      [userKey, ...keyOf(subject)],
    );
    if (inserted.rows[0]) return toRecord(inserted.rows[0]);
    // Lost a concurrent create — the winner's row is the thread.
    const winner = await this.select(pool, userKey, subject);
    if (!winner) throw new Error('composer thread vanished between insert and select');
    return winner;
  }

  /**
   * Clear (owner, 2026-07-14): drop the user's thread about `subject` — events
   * cascade with the row. Returns false when there was nothing to clear or
   * persistence is off (memory-only mode clears client-side only).
   */
  async deleteThread(userKey: string, subject: ThreadSubject): Promise<{ threadId: string } | null> {
    if (!this.enabled) return null;
    const pool = this.mustPool();
    const found = await this.select(pool, userKey, subject);
    if (!found) return null;
    await pool.query(`DELETE FROM composer_threads WHERE id = $1`, [found.id]);
    return { threadId: found.id };
  }

  /** Deletes everybody's threads about workflows never saved in which nothing was written for `days` days, passing over one in use; how many. */
  async deleteUnsavedUnused(days: number): Promise<number> {
    const res = await this.mustPool().query(
      `DELETE FROM composer_threads WHERE id IN (
         SELECT id FROM composer_threads
          WHERE workflow_id IS NULL AND updated_at < now() - make_interval(days => $1)
            FOR UPDATE SKIP LOCKED)`,
      [days],
    );
    return res.rowCount ?? 0;
  }

  /**
   * Async write-through of one emitted event. Non-blocking: failures log and
   * the stream continues; the per-thread chain keeps arrival order. The PK
   * (thread_id, seq) makes duplicate writes (double sessions, retries) inert.
   */
  append(threadId: string, event: SequencedComposerEvent): void {
    if (!this.pool) return;
    const pool = this.pool;
    const prev = this.chains.get(threadId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        const { seq, ...wire } = event;
        await pool.query(
          `WITH ins AS (
             INSERT INTO composer_thread_events (thread_id, seq, event)
             VALUES ($1, $2, $3::jsonb)
             ON CONFLICT DO NOTHING
           )
           UPDATE composer_threads
              SET last_seq = GREATEST(last_seq, $2), updated_at = now()
            WHERE id = $1`,
          [threadId, seq, wholeJson(wire)],
        );
      })
      .catch((err: unknown) => {
        this.logger.warn(
          `event write-through failed (thread ${threadId}, seq ${event.seq}): ${messageOf(err)}`,
        );
      })
      .finally(() => {
        if (this.chains.get(threadId) === next) this.chains.delete(threadId);
      });
    this.chains.set(threadId, next);
  }

  /** Remember the SDK session id so a rehydrated thread can resume its transcript. */
  recordSdkSession(threadId: string, sdkSessionId: string): void {
    if (!this.pool) return;
    void this.pool
      .query(`UPDATE composer_threads SET sdk_session_id = $2, updated_at = now() WHERE id = $1`, [
        threadId,
        sdkSessionId,
      ])
      .catch((err: unknown) => {
        this.logger.warn(`sdk session update failed (thread ${threadId}): ${messageOf(err)}`);
      });
  }

  /**
   * The composer's accept path re-keyed a scratch session to the created
   * workflow: move the thread with it. If a thread for (user, workflow)
   * already exists, the SCRATCH thread's events win — they ARE the history —
   * so the standing row is dropped and the scratch thread takes the key.
   * A workflow deleted meanwhile takes the thread with it, as its delete would
   * have had the rekey come first; false then.
   */
  async rekey(threadId: string, workflowId: string): Promise<boolean> {
    const pool = this.mustPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // The workflow row before its threads, as every write under a workflow takes it (constitution #11).
      const workflow = await client.query(`SELECT 1 FROM workflows WHERE id = $1 FOR KEY SHARE`, [
        workflowId,
      ]);
      if (workflow.rowCount === 0) {
        await client.query(`DELETE FROM composer_threads WHERE id = $1 AND workflow_id IS NULL`, [threadId]);
        await client.query('COMMIT');
        return false;
      }
      await client.query(
        `DELETE FROM composer_threads
          WHERE user_key = (SELECT user_key FROM composer_threads WHERE id = $1)
            AND workflow_id = $2 AND id <> $1`,
        [threadId, workflowId],
      );
      await client.query(
        `UPDATE composer_threads SET workflow_id = $2, draft_id = NULL, updated_at = now() WHERE id = $1`,
        [threadId, workflowId],
      );
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** The thread's event log after `afterSeq`, in emit order — the attach replay source. */
  async loadEvents(threadId: string, afterSeq: number): Promise<SequencedComposerEvent[]> {
    const pool = this.mustPool();
    const res = await pool.query<{ seq: number; event: Omit<SequencedComposerEvent, 'seq'> }>(
      `SELECT seq, event FROM composer_thread_events
        WHERE thread_id = $1 AND seq > $2
        ORDER BY seq`,
      [threadId, afterSeq],
    );
    return res.rows.map((r) => ({ ...r.event, seq: r.seq }) as SequencedComposerEvent);
  }

  /**
   * Whether the SDK's transcript file for a stored session id still exists —
   * the resume gate after rehydration. Gone (restart elsewhere, cleanup) →
   * the next turn starts a fresh SDK session; the prompt re-seeds context
   * (canvas state travels with every message).
   */
  transcriptExists(sdkSessionId: string): boolean {
    if (!/^[0-9a-f-]{36}$/i.test(sdkSessionId)) return false;
    const root = this.transcripts;
    try {
      return readdirSync(root).some((dir) => existsSync(join(root, dir, `${sdkSessionId}.jsonl`)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(`cannot look for composer transcripts in ${root}: ${String(err)}`);
      }
      return false;
    }
  }

  /** Which of `ids` are still threads. */
  async existingThreads(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const res = await this.mustPool().query<{ id: string }>(
      `SELECT id FROM composer_threads WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return new Set(res.rows.map((r) => r.id));
  }

  /** Which of the SDK session ids `ids` a thread still holds, to resume. */
  async heldSdkSessions(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const res = await this.mustPool().query<{ sdk_session_id: string }>(
      `SELECT sdk_session_id FROM composer_threads WHERE sdk_session_id = ANY($1::text[])`,
      [ids],
    );
    return new Set(res.rows.map((r) => r.sdk_session_id));
  }

  /** Waits for every in-flight write chain to settle. */
  async flush(): Promise<void> {
    await Promise.all([...this.chains.values()]);
  }

  async onApplicationShutdown(): Promise<void> {
    const stored = this.flush().then(() => this.pool?.end());
    await settlesWithin(stored, this.deadline.remainingMs());
  }

  private mustPool(): Pool {
    if (!this.pool) throw new Error('thread persistence is disabled (DATABASE_URL is not set)');
    return this.pool;
  }

  // A release before draft ids moves a thread to its workflow with the id still on it, so a workflow's is found without.
  private async select(pool: Pool, userKey: string, subject: ThreadSubject): Promise<ThreadRecord | null> {
    const res = await pool.query<ThreadRow>(
      `SELECT ${THREAD_COLUMNS} FROM composer_threads
        WHERE user_key = $1 AND workflow_id IS NOT DISTINCT FROM $2::uuid
          AND (workflow_id IS NOT NULL OR draft_id IS NOT DISTINCT FROM $3::uuid)`,
      [userKey, ...keyOf(subject)],
    );
    return res.rows[0] ? toRecord(res.rows[0]) : null;
  }
}

/** `subject` as its columns hold it: a workflow's thread names no draft. */
function keyOf({ workflowId, draftId }: ThreadSubject): [string | null, string | null] {
  return [workflowId, workflowId === null ? draftId : null];
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

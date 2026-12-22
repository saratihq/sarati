import { Logger } from '@nestjs/common';

import type { Sql } from '../database/sql-port';
import { SIGN_IN_EVENT_LOCK_WAIT_MS, SIGN_IN_EVENT_WAIT_MS } from './limits';

const logger = new Logger('AccountEvents');

/** Run `write`, which records `type` about the accounts `userIds`, in a savepoint of the caller's transaction and within {@link SIGN_IN_EVENT_WAIT_MS}: one that fails loses only the record, never the act (constitution row 30). */
export async function orLost(
  sql: Sql,
  type: string,
  userIds: readonly string[],
  write: (timed: Sql) => Promise<void>,
): Promise<void> {
  await sql('SAVEPOINT account_event');
  try {
    const [before] = await sql<{ lock_wait: string; statement: string }>(
      `SELECT current_setting('lock_timeout') AS lock_wait, current_setting('statement_timeout') AS statement`,
    );
    const until = Date.now() + SIGN_IN_EVENT_WAIT_MS;
    await write(async (text, params) => {
      await limitWaits(sql, `${SIGN_IN_EVENT_LOCK_WAIT_MS}ms`, `${Math.max(1, until - Date.now())}ms`);
      return sql(text, params);
    });
    await limitWaits(sql, before!.lock_wait, before!.statement);
    await sql('RELEASE SAVEPOINT account_event');
  } catch (err) {
    await sql('ROLLBACK TO SAVEPOINT account_event');
    lost(type, userIds, err);
  }
}

/** Log that the record `type` of each of `userIds` was lost, naming the event and the account alone: a database error can quote what it was given. */
export function lost(type: string, userIds: readonly string[], err: unknown): void {
  const code = (err as { code?: unknown } | null)?.code;
  const why = typeof code === 'string' ? ` (${code})` : '';
  for (const userId of userIds) logger.error(`Lost the record ${type} of account ${userId}${why}`);
}

async function limitWaits(sql: Sql, lockWait: string, statement: string): Promise<void> {
  await sql(`SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`, [
    lockWait,
    statement,
  ]);
}

import type { EntityManager } from 'typeorm';

import { COMPOSIO_ACCOUNT_LOCK_SPACE } from '../database/advisory-lock-spaces';
import { RuntimeTriggerActivationEntity } from '../database/entities/runtime-trigger-activation.entity';

/** The database connection that holds a lock, as the locks here ask it. */
export interface LockConnection {
  query(sql: string, values: unknown[]): Promise<{ rows: Array<{ locked?: boolean }> }>;
}

/** `connection` for several that share it: each question waits for the answer to the one before, since the driver takes one at a time. */
export function inTurn(connection: LockConnection): LockConnection {
  let before: Promise<unknown> = Promise.resolve();
  return {
    query: (sql, values) => {
      const answer = before.then(() => connection.query(sql, values));
      before = answer.catch(() => undefined);
      return answer;
    },
  };
}

/** Run `work`, which sets a trigger up on a Composio account and records it, while none there is deleted; others set up beside it. The lock is `connection`'s. */
export async function whileNoneIsDeleted<T>(
  connection: LockConnection,
  accountId: string,
  work: () => Promise<T>,
): Promise<T> {
  await connection.query('SELECT pg_advisory_lock_shared($1, hashtext($2))', keyOf(accountId));
  try {
    return await work();
  } finally {
    await connection.query('SELECT pg_advisory_unlock_shared($1, hashtext($2))', keyOf(accountId));
  }
}

/** Run `work`, which deletes a trigger on a Composio account, alone there, waiting for whoever is setting one up or deleting one. */
export async function whileNoneIsSetUp<T>(
  connection: LockConnection,
  accountId: string,
  work: () => Promise<T>,
): Promise<T> {
  await connection.query('SELECT pg_advisory_lock($1, hashtext($2))', keyOf(accountId));
  return alone(connection, accountId, work);
}

/** {@link whileNoneIsSetUp}, or `null`, without waiting, while somebody is at the account or waits for it. */
export async function ifNoneIsSetUp<T>(
  connection: LockConnection,
  accountId: string,
  work: () => Promise<T>,
): Promise<T | null> {
  const { rows } = await connection.query(
    'SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked',
    keyOf(accountId),
  );
  return rows[0]?.locked ? alone(connection, accountId, work) : null;
}

/** Whether a live activation holds `instanceId`: Composio answers one id for one account, trigger and settings, so a delete asks this under the account's lock. */
export function heldByLiveActivation(em: EntityManager, instanceId: string): Promise<boolean> {
  return em.exists(RuntimeTriggerActivationEntity, {
    where: { composioTriggerInstanceId: instanceId, paused: false },
  });
}

async function alone<T>(connection: LockConnection, accountId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } finally {
    await connection.query('SELECT pg_advisory_unlock($1, hashtext($2))', keyOf(accountId));
  }
}

function keyOf(accountId: string): [number, string] {
  return [COMPOSIO_ACCOUNT_LOCK_SPACE, accountId];
}

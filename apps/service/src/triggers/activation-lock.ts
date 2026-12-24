import { Logger } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';

import { ACTIVATION_LOCK_SPACE } from '../database/advisory-lock-spaces';

/** Run `work` holding the activation's lock, waiting for it, so a teardown or stand-up never overlaps a poll. */
export async function withActivationLock<T>(
  pool: Pool,
  activationId: string,
  work: (connection: PoolClient) => Promise<T>,
): Promise<T> {
  return onLockConnection(pool, `Activation ${activationId}`, async (client) => {
    await client.query('SELECT pg_advisory_lock($1, hashtext($2))', [ACTIVATION_LOCK_SPACE, activationId]);
    return holding(client, activationId, () => work(client));
  });
}

/** Run `work` holding the activation's lock if it is free; `null`, without waiting, while another holder has it. */
export async function ifActivationUnlocked<T>(
  pool: Pool,
  activationId: string,
  work: () => Promise<T>,
): Promise<T | null> {
  return onLockConnection(pool, `Activation ${activationId}`, async (client) => {
    const { rows } = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked',
      [ACTIVATION_LOCK_SPACE, activationId],
    );
    return rows[0]?.locked ? holding(client, activationId, work) : null;
  });
}

async function holding<T>(client: PoolClient, activationId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } finally {
    await client.query('SELECT pg_advisory_unlock($1, hashtext($2))', [ACTIVATION_LOCK_SPACE, activationId]);
  }
}

/** Run `body` on a connection of its own, which holds the session locks it takes; `holder` is who the log says lost them with it. */
export async function onLockConnection<T>(
  pool: Pool,
  holder: string,
  body: (connection: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  // Checked out, the connection is out of the pool's hearing; unheard, its 'error' would end the process.
  let heard = false;
  const lost = (err: Error): void => {
    if (heard) return;
    heard = true;
    new Logger('ActivationLock').warn(`${holder} lost its lock with its database connection: ${err.message}`);
  };
  client.on('error', lost);
  try {
    const result = await body(client);
    client.release();
    return result;
  } catch (err) {
    // A session lock lasts as long as its connection, so one that may still hold it is closed, not pooled.
    client.release(true);
    throw err;
  } finally {
    client.off('error', lost);
  }
}

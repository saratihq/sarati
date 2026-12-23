import { createHash } from 'node:crypto';

import type { Sql } from '../database/sql-port';
import { liveAccountSql } from './deleted-user';

// Bound to the account and never the address itself, so it says nothing once the account moves to another.
const hashOf = (userId: string, address: string): string =>
  createHash('sha256').update(`${userId}.${address.toLowerCase()}`).digest('hex');

/** Notes that a mail server refused `address`, the live account `userId`'s, for good. */
export async function noteRefusedAddress(sql: Sql, userId: string, address: string): Promise<void> {
  await sql(
    `INSERT INTO refused_addresses (user_id, address_hash)
     SELECT u.id, $2 FROM users u WHERE u.id = $1 AND ${liveAccountSql('u')} FOR KEY SHARE
     ON CONFLICT (user_id) DO UPDATE SET address_hash = EXCLUDED.address_hash`,
    [userId, hashOf(userId, address)],
  );
}

/** Whether `address` is still the one refused for good to `userId`: neither changed, nor proven by a code or an email that arrived there since. */
export async function isRefusedAddress(sql: Sql, userId: string, address: string): Promise<boolean> {
  const rows = await sql(`SELECT 1 FROM refused_addresses WHERE user_id = $1 AND address_hash = $2`, [
    userId,
    hashOf(userId, address),
  ]);
  return rows.length > 0;
}

/** Mail reached `userId` again. */
export async function forgetRefusedAddress(sql: Sql, userId: string): Promise<void> {
  await sql(
    `WITH gone AS (DELETE FROM refused_addresses WHERE user_id = $1 RETURNING 1) SELECT count(*) FROM gone`,
    [userId],
  );
}

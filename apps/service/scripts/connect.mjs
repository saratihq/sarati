import { setTimeout as sleep } from 'node:timers/promises';

import pg from 'pg';

/** The advisory lock db:init and db:migrate take on their connection, so services booting on one database take turns at the schema. */
const SCHEMA_LOCK = 7_270_361;
/** What the nightly backup calls its connections (src/backup/database.ts). */
const BACKUP = 'sarati-backup';

/** Connect, or say in one line why not — a database still starting is expected at boot, not a crash. */
export async function connectOrExit(connectionString) {
  const client = new pg.Client({ connectionString });
  try {
    await client.connect();
  } catch (err) {
    console.error(`Cannot connect to the database: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  return client;
}

/** Take the schema's lock, ending a backup under way: its dump holds a lock on every table for as long as its upload lasts, and the start goes first. */
export async function lockSchema(client) {
  for (;;) {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SCHEMA_LOCK]);
    const { rowCount } = await client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = $1`,
      [BACKUP],
    );
    if (rowCount > 0)
      console.log('A backup was under way and was ended, so that Sarati can start. It is tried again.');
    if (rows[0].locked) return;
    await sleep(200);
  }
}

export const unlockSchema = (client) => client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]);

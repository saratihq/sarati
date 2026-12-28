import { Client } from 'pg';

import { FernetError, fernetDecrypt, looksLikeFernetToken } from '../common/crypto/fernet';

const SECRETS_LOOKED_AT = 1_000;
const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 10 * 60_000;
/** By this name a starting Sarati finds a backup's connections and ends them (scripts/connect.mjs). */
const BACKUP = 'sarati-backup';
/** The lock scripts/connect.mjs holds while it changes the schema. */
const SCHEMA_LOCK = 7_270_361;

/** What is counted in a database to tell a whole copy from a broken one. */
export interface Counts {
  accounts: number;
  workflows: number;
  versions: number;
}

/** A connection to `url`; losing it fails the next query instead of ending the process. */
export async function openDatabase(url: string): Promise<Client> {
  const db = new Client({
    connectionString: url,
    application_name: BACKUP,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  db.on('error', () => undefined);
  await db.connect();
  return db;
}

/** Aborts once the database ends `db` by itself; restic alone can go on for hours without noticing that its dump has ended. */
export function lossOf(db: Client): AbortSignal {
  const lost = new AbortController();
  db.once('error', () =>
    lost.abort(
      new Error(
        'the database connection was ended: Sarati started, which goes first, or the database stopped',
      ),
    ),
  );
  return lost.signal;
}

/** `url` for a program that connects by itself, under the same name. */
export function namedUrl(url: string): string {
  const named = new URL(url);
  named.searchParams.set('application_name', BACKUP);
  return named.href;
}

/** Whether nobody is changing the schema right now. Until `db` ends, a start that wants to change it knows of this connection. */
export async function schemaIsStill(db: Client): Promise<boolean> {
  const { rows } = await db.query<{ still: boolean }>('SELECT pg_try_advisory_lock_shared($1) AS still', [
    SCHEMA_LOCK,
  ]);
  return rows[0]!.still;
}

export async function countsOf(db: Client): Promise<Counts> {
  const { rows } = await db.query<Counts>(
    `SELECT (SELECT count(*)::int FROM users) AS accounts,
            (SELECT count(*)::int FROM workflows) AS workflows,
            (SELECT count(*)::int FROM workflow_versions) AS versions`,
  );
  return rows[0]!;
}

export async function sizeOf(db: Client): Promise<{ bytes: number; encoding: string }> {
  const { rows } = await db.query<{ bytes: string; encoding: string }>(
    `SELECT pg_database_size(current_database()) AS bytes, current_setting('server_encoding') AS encoding`,
  );
  return { bytes: Number(rows[0]!.bytes), encoding: rows[0]!.encoding };
}

/** Whether `key` opens at least one of the logins, platform keys and trigger secrets stored in the database, or null when none is stored. */
export async function opensASecret(db: Client, key: string): Promise<boolean | null> {
  const { rows } = await db.query<{ secret: string }>(
    `(SELECT credential AS secret FROM connections LIMIT $1)
     UNION ALL (SELECT secret FROM platform_secrets LIMIT $1)
     UNION ALL (SELECT secret FROM webhook_trigger_secrets LIMIT $1)`,
    [SECRETS_LOOKED_AT],
  );
  const sealed = rows.map((row) => row.secret).filter(looksLikeFernetToken);
  if (sealed.length === 0) return null;
  return sealed.some((secret) => opens(key, secret));
}

function opens(key: string, secret: string): boolean {
  try {
    fernetDecrypt(key, secret);
    return true;
  } catch (err) {
    if (err instanceof FernetError) return false;
    throw err;
  }
}

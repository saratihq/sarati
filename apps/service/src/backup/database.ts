import { Client } from 'pg';

import { FernetError, fernetDecrypt, looksLikeFernetToken } from '../common/crypto/fernet';

const SECRETS_LOOKED_AT = 1_000;
const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 10 * 60_000;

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
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  db.on('error', () => undefined);
  await db.connect();
  return db;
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

/** Whether `key` opens at least one of the secrets stored in the database, or null when none is stored. */
export async function opensASecret(db: Client, key: string): Promise<boolean | null> {
  const { rows } = await db.query<{ secret: string }>(
    ['credential FROM connections', 'secret FROM platform_secrets', 'secret_enc FROM user_totp']
      .concat('secret FROM webhook_trigger_secrets')
      .map((stored) => `(SELECT ${stored.replace(' FROM', ' AS secret FROM')} LIMIT ${SECRETS_LOOKED_AT})`)
      .join(' UNION ALL '),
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

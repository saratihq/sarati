import { Client } from 'pg';

import { ACCOUNT_DELETED } from '../accounts/deleted-user';
import { errorMessage } from '../common/error-message';
import type { Sql } from '../database/sql-port';
import { heldAddress, spellingsOf } from '../mail/recipient';

const ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Print `message` to stderr and exit 1. */
export function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** A client connected to DATABASE_URL; fails when it is not set. */
export async function connectDatabase(): Promise<Client> {
  const url = process.env.DATABASE_URL;
  if (!url) fail('DATABASE_URL is not set — run this where the service runs.');
  const db = new Client({ connectionString: url });
  await db.connect();
  return db;
}

/** Run `work` in one transaction on `db`, rolled back if it throws. */
export async function inTransaction<T>(db: Client, work: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  try {
    const result = await work();
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }
}

/** Run an operator CLI's `main`, failing with the message of anything it throws. */
export function runCli(main: () => Promise<void>): void {
  main().catch((err: unknown) => {
    fail(errorMessage(err));
  });
}

/** An account an operator named. */
export interface NamedAccount {
  id: string;
  email: string;
  clerk_user_id: string | null;
  live: boolean;
}

interface Row extends NamedAccount {
  email_verified: boolean;
}

/** How a lookup answers a deleted account, and whether it locks the rows it reads. */
export interface AccountLookup {
  deleted: 'refuse' | 'answer';
  lock?: boolean;
}

const SELECT = `SELECT u.id, u.email, u.clerk_user_id, u.email_verified, u.deleted_at IS NULL AS live FROM users u`;

/** The account `who` names by id, or by email as {@link accountByEmail} finds it; a deleted one is refused, or with `deleted: 'answer'` named. `lock` takes the rows read FOR NO KEY UPDATE. */
export async function accountOf(sql: Sql, who: string, opts: AccountLookup): Promise<NamedAccount> {
  if (!ID_SHAPE.test(who)) return accountByEmail(sql, who, opts);
  const [row] = await sql<Row>(`${SELECT} WHERE u.id = $1${opts.lock ? ' FOR NO KEY UPDATE' : ''}`, [who]);
  const account = row ?? fail(`No account with the id ${who}.`);
  return account.live || opts.deleted === 'answer' ? account : fail(ACCOUNT_DELETED);
}

/** The live account that holds `email`, in any spelling of its domain, confirmed; with `deleted: 'answer'`, a deleted one using it, in the spelling it kept, when no live account does. */
export async function accountByEmail(sql: Sql, email: string, opts: AccountLookup): Promise<NamedAccount> {
  const address = heldAddress(email);
  const spellings = spellingsOf(email).filter((spelling) => heldAddress(spelling) === address);
  const rows = await sql<Row>(
    `${SELECT} WHERE lower(u.email) = ANY($1::text[]) ORDER BY u.deleted_at DESC NULLS FIRST, u.id${opts.lock ? ' FOR NO KEY UPDATE' : ''}`,
    [spellings],
  );
  const live = rows.filter((row) => row.live);
  const holder = live.find((row) => row.email_verified);
  if (holder) return holder;
  const deleted = rows.find((row) => !row.live);
  if (live.length === 0 && deleted && opts.deleted === 'answer') return deleted;
  if (live.length === 0) fail(`No account with the email ${address}.`);
  fail(
    `No account holds ${address} confirmed: the ones using it, ${live.map((row) => row.id).join(', ')}, have an address their identity provider never confirmed.`,
  );
}

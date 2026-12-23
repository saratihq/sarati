import { Client } from 'pg';

import { ACCOUNT_DELETED } from '../accounts/deleted-user';
import { ownAddressSql } from '../accounts/own-address';
import { recordOperatorIdentity } from '../auth/account-events';
import { type Credential, recordCredentialsEnded } from '../auth/credential-events';
import { errorMessage } from '../common/error-message';
import { openSignupOf } from '../config/env.config';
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
  email_verified: boolean;
  /** An invite only vouched for its address. */
  email_vouched: boolean;
  /** Its address is its own (`ownAddressSql`), so password sign-in there reaches it. */
  own_address: boolean;
  password: boolean;
  /** The issuers it has an identity at. */
  issuers: string[];
}

/** What handing a vouched account over ended: the issuers it was connected to, how many API keys were revoked and how many agents were disconnected, an approval whose code was never redeemed being none. */
export interface HandedOver {
  issuers: string[];
  keys: number;
  agents: number;
}

/** How a lookup answers a deleted account, and whether it locks the rows it reads. */
export interface AccountLookup {
  deleted: 'refuse' | 'answer';
  lock?: boolean;
}

const SELECT = `SELECT u.id, u.email, u.clerk_user_id, u.email_verified, u.email_vouched,
                       ${ownAddressSql('u', '$1')} AS own_address,
                       u.hashed_password IS NOT NULL AS password,
                       ARRAY(SELECT i.issuer FROM user_identities i WHERE i.user_id = u.id ORDER BY i.issuer) AS issuers,
                       u.deleted_at IS NULL AS live
                  FROM users u`;

/** The account `who` names by id, or by email as {@link accountByEmail} finds it; a deleted one is refused, or with `deleted: 'answer'` named. `lock` takes the rows read FOR NO KEY UPDATE. */
export async function accountOf(sql: Sql, who: string, opts: AccountLookup): Promise<NamedAccount> {
  if (!ID_SHAPE.test(who)) return accountByEmail(sql, who, opts);
  const [row] = await sql<NamedAccount>(
    `${SELECT} WHERE u.id = $2${opts.lock ? ' FOR NO KEY UPDATE OF u' : ''}`,
    [openSignupOf(process.env), who],
  );
  const account = row ?? fail(`No account with the id ${who}.`);
  return account.live || opts.deleted === 'answer' ? account : fail(ACCOUNT_DELETED);
}

/** The one live account using `email`, in any spelling of its domain, when it holds it confirmed; with `deleted: 'answer'`, a deleted one using it, in the spelling it kept, when no live account does. Given an address several live accounts use, or one the only live account using it does not hold confirmed, it changes nothing and fails naming each account using it, how it holds the address and how it signs in, so the operator passes the id of the one they mean (constitution rows 20 and 31). */
export async function accountByEmail(sql: Sql, email: string, opts: AccountLookup): Promise<NamedAccount> {
  const address = heldAddress(email);
  const spellings = spellingsOf(email).filter((spelling) => heldAddress(spelling) === address);
  const rows = await sql<NamedAccount>(
    `${SELECT} WHERE lower(u.email) = ANY($2::text[]) ORDER BY u.deleted_at DESC NULLS FIRST, u.created_at, u.id${opts.lock ? ' FOR NO KEY UPDATE OF u' : ''}`,
    [openSignupOf(process.env), spellings],
  );
  const live = rows.filter((row) => row.live);
  if (live.length === 1 && live[0]!.email_verified) return live[0]!;
  const deleted = rows.find((row) => !row.live);
  if (live.length === 0 && deleted && opts.deleted === 'answer') return deleted;
  if (live.length === 0) fail(`No account with the email ${address}.`);
  fail(
    [
      live.length > 1
        ? `${live.length} accounts use ${address}, so nothing was changed. Check who asked, then pass the id of the account you mean:`
        : `The only account using ${address} doesn't hold it confirmed, so nothing was changed. Check who asked, then pass the account's id:`,
      ...live.map((row) => `  ${row.id}  ${standingOf(row)}; signs in with ${waysInOf(row)}`),
    ].join('\n'),
  );
}

function standingOf(row: NamedAccount): string {
  if (row.email_verified) return 'confirmed';
  if (!row.email_vouched) return 'not confirmed';
  return row.own_address
    ? 'vouched for by an invite, never proven'
    : 'vouched for by an invite, never proven, and another account has confirmed it';
}

function waysInOf(row: NamedAccount): string {
  const ways = [...(row.password && row.own_address ? ['password'] : []), ...row.issuers];
  return ways.length > 0 ? ways.join(', ') : 'nothing';
}

/** Throws, so a transaction it runs in rolls back, for an account password sign-in doesn't reach, its address not its own (`ownAddressSql`): a password set for it would be no way in (constitution row 31). */
export function assertPasswordSignsIn(account: NamedAccount): void {
  if (account.own_address) return;
  const why = account.email_vouched
    ? `Another account holds ${account.email} confirmed, so password sign-in there doesn't reach this one, which an invite only vouched for, and a password would be no way in`
    : `${account.email} is not an address this account holds confirmed, so password sign-in there doesn't reach it, and a password would be no way in`;
  const removal = account.email_vouched ? ` To remove it instead: sarati-delete-account ${account.id}` : '';
  throw new Error(`${why}. Nothing was changed. It signs in with ${waysInOf(account)}.${removal}`);
}

/** In the caller's transaction, under the row lock its password write took: when an invite only vouched for `userId`'s address, disconnect every provider and every connected agent and revoke every API key, so the password the operator set is its only way in (constitution row 31); null when the address is not vouched. */
export async function handOver(sql: Sql, userId: string): Promise<HandedOver | null> {
  const [ended] = await sql<{
    vouched: boolean;
    issuers: string[];
    keys: Credential[];
    agents: Credential[];
  }>(
    `WITH account AS (SELECT id FROM users WHERE id = $1 AND email_vouched),
          identities AS (DELETE FROM user_identities i USING account a WHERE i.user_id = a.id RETURNING i.issuer),
          keys AS (UPDATE api_keys k SET revoked_at = now() FROM account a
                    WHERE k.user_id = a.id AND k.revoked_at IS NULL RETURNING k.id, k.user_id, k.org_id, k.name),
          agents AS (DELETE FROM agent_grants g USING account a WHERE g.user_id = a.id
                     RETURNING g.id, g.user_id, g.org_id, g.client_id, g.client_name AS name,
                               g.code_redeemed_at IS NOT NULL AS connected)
     SELECT EXISTS (SELECT 1 FROM account) AS vouched,
            ARRAY(SELECT issuer FROM identities ORDER BY issuer) AS issuers,
            (SELECT COALESCE(json_agg(k), '[]') FROM keys k) AS keys,
            (SELECT COALESCE(json_agg(g), '[]') FROM agents g WHERE g.connected) AS agents`,
    [userId],
  );
  if (!ended?.vouched) return null;
  for (const issuer of ended.issuers) await recordOperatorIdentity(sql, userId, issuer, 'unlinked');
  await recordCredentialsEnded(sql, 'api_key', ended.keys, 'operator');
  await recordCredentialsEnded(sql, 'agent', ended.agents, 'operator');
  return { issuers: ended.issuers, keys: ended.keys.length, agents: ended.agents.length };
}

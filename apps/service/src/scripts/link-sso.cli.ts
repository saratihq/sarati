import { randomUUID } from 'node:crypto';

import type { Client } from 'pg';

import { recordLeaving } from '../accounts/held-addresses';
import { recordOperatorIdentity } from '../auth/account-events';
import { revokeSessions } from '../auth/sessions/session-rows';
import {
  isClerkUserId,
  UNCONNECTED_ACCOUNTS_SQL,
  type UnconnectedAccount,
} from '../auth/sign-in/unconnected-accounts';
import { ADMISSION_LOCK_SPACE } from '../database/advisory-lock-spaces';
import { sqlOverClient } from '../database/sql-port';
import { accountOf, connectDatabase, fail, runCli, type NamedAccount } from './operator-cli';

const USAGE = `Usage:
  pnpm auth:link-sso --list                      accounts not connected to OIDC_ISSUER that signed in some other way
  pnpm auth:link-sso <email|account id> [<sub>]  connect one — to <sub>, or to the subject the retired token sign-in stored
  pnpm auth:link-sso --all                       connect every account the retired token sign-in made to the subject it stored
Add --move to take <sub> off an account a first sign-in made by mistake.`;

// `pnpm auth:link-sso …`: shell access to the box is the proof that an account is that subject at OIDC_ISSUER.
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const move = args.includes('--move');
  const [who, subject, ...extra] = args.filter((arg) => arg !== '--move');
  const listing = who === '--list' || who === '--all';
  if (!who || extra.length > 0 || (listing && (subject !== undefined || move))) fail(USAGE);

  const issuer = process.env.OIDC_ISSUER?.trim();
  if (!issuer)
    fail('OIDC_ISSUER is not set — run this where the service runs, with single sign-on configured.');

  const db = await connectDatabase();
  try {
    if (who === '--list') return await list(db, issuer);
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
    if (who === '--all') await linkAll(db, issuer);
    else {
      const account = await accountOf(sqlOverClient(db), who.trim(), { deleted: 'refuse', lock: true });
      await linkOne(db, issuer, account, subject?.trim(), move);
    }
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
}

async function list(db: Client, issuer: string): Promise<void> {
  const { rows } = await db.query<UnconnectedAccount>(UNCONNECTED_ACCOUNTS_SQL, [issuer]);
  if (rows.length === 0) {
    process.stdout.write(`Every account that signed in some other way is connected to ${issuer}.\n`);
    return;
  }
  for (const row of rows) {
    const known = [
      ...(row.clerk_user_id
        ? [
            `${row.clerk_user_id} (${isClerkUserId(row.clerk_user_id) ? 'Clerk' : 'the retired token sign-in'})`,
          ]
        : []),
      ...row.elsewhere.map((identity) => `${identity.subject} at ${identity.issuer}`),
    ];
    const vouched = row.vouched ? '\tvouched for by an invite, never proven' : '';
    process.stdout.write(`${row.id}\t${row.email}\t${known.join('; ')}${vouched}\n`);
  }
}

async function linkAll(db: Client, issuer: string): Promise<void> {
  const { rows } = await db.query<UnconnectedAccount>(UNCONNECTED_ACCOUNTS_SQL, [issuer]);
  let linked = 0;
  for (const row of rows) {
    const stored = row.clerk_user_id;
    const why = !stored
      ? 'it holds no subject from the retired token sign-in — connect it alone with the subject your provider issues'
      : isClerkUserId(stored)
        ? 'it was made by Clerk — connect it alone with the subject your provider issues'
        : await heldElsewhere(db, issuer, stored, row.id);
    if (why) {
      process.stdout.write(`Skipped ${row.email}: ${why}.\n`);
      continue;
    }
    await insertIdentity(db, issuer, row.id, stored!);
    process.stdout.write(`Linked ${row.email} to ${stored} at ${issuer}.\n`);
    linked += 1;
  }
  process.stdout.write(`${linked} connected, ${rows.length - linked} skipped.\n`);
}

async function heldElsewhere(
  db: Client,
  issuer: string,
  subject: string,
  userId: string,
): Promise<string | null> {
  const { rows } = await db.query<{ email: string }>(
    `SELECT u.email FROM user_identities i JOIN users u ON u.id = i.user_id
      WHERE i.issuer = $1 AND i.subject = $2 AND i.user_id <> $3`,
    [issuer, subject, userId],
  );
  const holder = rows[0];
  return holder
    ? `${subject} already signs in to ${holder.email} — connect it alone with --move if a first sign-in made that account by mistake`
    : null;
}

function subjectFor(account: NamedAccount, given: string | undefined): string {
  if (given !== undefined) return given;
  const stored = account.clerk_user_id;
  if (!stored) {
    fail(
      `${account.email} holds no subject from the retired token sign-in — pass the subject your provider issues for this person.`,
    );
  }
  if (isClerkUserId(stored)) {
    fail(
      `${account.email} was made by Clerk, and ${stored} was issued by Clerk, not your provider — pass the subject your provider issues for this person.`,
    );
  }
  return stored;
}

async function linkOne(
  db: Client,
  issuer: string,
  account: NamedAccount,
  given: string | undefined,
  move: boolean,
): Promise<void> {
  if (account.email_vouched) {
    fail(
      account.own_address
        ? `${account.email} is only vouched for by an invite, never proven, so nothing was connected: the password whoever made it set would still sign in beside the subject. Whoever made it connects single sign-on in Settings → Security; if they can't sign in, hand it to them first with sarati-set-password ${account.id}.`
        : `${account.email} is only vouched for by an invite, never proven, and another account has confirmed it since, so nothing was connected. Whoever made it can connect single sign-on in Settings → Security while signed in; to remove it instead: sarati-delete-account ${account.id}.`,
    );
  }
  const subject = subjectFor(account, given);
  if (!subject || subject.length > 255 || /\p{Cc}/u.test(subject))
    fail('That subject is not one a provider issues.');
  const held = await db.query<{ user_id: string; subject: string }>(
    'SELECT user_id, subject FROM user_identities WHERE issuer = $1 AND (subject = $2 OR user_id = $3)',
    [issuer, subject, account.id],
  );
  const own = held.rows.find((row) => row.user_id === account.id);
  if (own?.subject === subject) {
    process.stdout.write(`${account.email} already signs in as ${subject} at ${issuer}.\n`);
    return;
  }
  if (own) {
    fail(
      `${account.email} is already connected to a different subject at ${issuer} — disconnect it in Settings first.`,
    );
  }
  const other = held.rows.find((row) => row.user_id !== account.id);
  if (other && !move) {
    fail(
      `${subject} at ${issuer} already signs in to another account (${other.user_id}). If a first sign-in made that account by mistake, run this again with --move.`,
    );
  }
  if (other) await moveOff(db, issuer, subject, other.user_id);
  await insertIdentity(db, issuer, account.id, subject);
  process.stdout.write(
    `Linked ${account.email} to ${subject} at ${issuer}. Their next single sign-on lands in this account.\n`,
  );
}

// Left with no password, the account can no longer sign in by its address, so it gives the address up.
async function moveOff(db: Client, issuer: string, subject: string, userId: string): Promise<void> {
  const { rows } = await db.query<{ email: string; email_verified: boolean; hashed_password: string | null }>(
    'SELECT email, email_verified, hashed_password FROM users WHERE id = $1 FOR NO KEY UPDATE',
    [userId],
  );
  const holder = rows[0]!;
  await db.query('DELETE FROM user_identities WHERE issuer = $1 AND subject = $2', [issuer, subject]);
  await recordOperatorIdentity(sqlOverClient(db), userId, issuer, 'unlinked');
  const ended = await revokeSessions(sqlOverClient(db), userId, 'provider_disconnected', issuer);
  const releases = holder.hashed_password === null;
  if (releases) {
    await db.query('UPDATE users SET email_verified = false, updated_at = now() WHERE id = $1', [userId]);
    await recordLeaving(sqlOverClient(db), userId, { email: holder.email, confirmed: holder.email_verified });
  }
  process.stdout.write(
    `Moved ${subject} at ${issuer} from ${holder.email} (${userId}), which keeps what it holds but no longer signs in through single sign-on${releases ? ' and gives up its address' : ''}: ${ended} session(s) it signed in through single sign-on ended.\n`,
  );
}

async function insertIdentity(db: Client, issuer: string, userId: string, subject: string): Promise<void> {
  await db.query(
    `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
     VALUES ($1, $2, $3, $4, NULL, now())`,
    [randomUUID(), userId, issuer, subject],
  );
  await recordOperatorIdentity(sqlOverClient(db), userId, issuer, 'linked');
}

runCli(main);

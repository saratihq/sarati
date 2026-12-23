import { liveAccountSql } from '../accounts/deleted-user';
import { ADMISSION_LOCK_SPACE } from '../database/advisory-lock-spaces';
import type { Sql } from '../database/sql-port';
import { emitAccountEvent } from './account-events';
import { endPasswordResets } from './email-challenges';
import { BREACH_RECHECK_AFTER_MS } from './limits';
import { clearSignInFailures, ownMailboxKeyOf } from './local/sign-in-failures';
import type { IssuedSession } from './sessions/issued-session';
import { sessionEnded } from './sessions/session-principal';
import { endOtherSessions, holdKeptSession, revokeSessions } from './sessions/session-rows';

/** Who set a password, as its `user.password_changed` event records it (persisted): the operator's CLI, an emailed reset, a change from Settings, or a first password set there. */
export type PasswordWriter = 'operator' | 'reset' | 'change' | 'set';

/** A password to write: the account, its new hash, who set it, the one session it keeps (null ends every one), and `SECRET_KEY` and `OPEN_SIGNUP`, which pick the failure count of password sign-in at its address; `SECRET_KEY` also signs the session kept. */
export interface PasswordWrite {
  userId: string;
  hashedPassword: string;
  via: PasswordWriter;
  keepSessionId: string | null;
  secretKey: string;
  openSignup: boolean;
}

/** Set an account's password hash in the caller's transaction, under the admission lock and its row, and with it end every session but the one kept, every reset code it has waiting and the failure count of password sign-in at its address while that is its own (`ownMailboxKeyOf`); the session kept, under its new id, null for none; false when the account is gone or deleted, or the session to keep has ended. The one writer of an existing account's `users.hashed_password` (constitution rows 20 and 30); every caller checked the password against the breached list first. */
export async function writePassword(
  sql: Sql,
  write: PasswordWrite,
): Promise<{ kept: IssuedSession | null } | false> {
  const { userId, via, keepSessionId } = write;
  await sql('SELECT pg_advisory_xact_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
  const [account] = await sql(
    `SELECT u.id FROM users u WHERE u.id = $1 AND ${liveAccountSql('u')} FOR NO KEY UPDATE OF u`,
    [userId],
  );
  if (!account) return false;
  if (keepSessionId !== null && !(await holdKeptSession(sql, userId, keepSessionId))) return false;
  await sql(
    `WITH written AS (
       UPDATE users SET hashed_password = $2, password_checked_at = now(), updated_at = now() WHERE id = $1 RETURNING id)
     SELECT id FROM written`,
    [userId, write.hashedPassword],
  );
  const kept = await endSessions(sql, write);
  await endPasswordResets(sql, userId);
  const mailbox = await ownMailboxKeyOf(sql, write.secretKey, write.openSignup, userId);
  if (mailbox) await clearSignInFailures(sql, mailbox);
  await emitAccountEvent(sql, userId, 'user.password_changed', { via });
  return { kept };
}

async function endSessions(sql: Sql, write: PasswordWrite): Promise<IssuedSession | null> {
  const { userId, via, keepSessionId: keep, secretKey } = write;
  const reason = via === 'reset' ? 'password_reset' : 'password_changed';
  if (keep === null) {
    await revokeSessions(sql, userId, reason);
    return null;
  }
  const others = await endOtherSessions(sql, { userId, keep, reason, secretKey });
  if (!others) throw sessionEnded();
  return others.kept;
}

/** Whether a sign-in checks the account's password against the breached list again: it never was, it changed since, or the last check is a week old. */
export function breachRecheckDue(
  account: { passwordCheckedAt: Date | null; updatedAt: Date | null },
  at: Date = new Date(),
): boolean {
  const checked = account.passwordCheckedAt;
  if (!checked || (account.updatedAt && checked < account.updatedAt)) return true;
  return at.getTime() - checked.getTime() >= BREACH_RECHECK_AFTER_MS;
}

/** Record, in the caller's transaction, that the account's password, while still `checkedHash`, is on no breached list. */
export async function markPasswordChecked(sql: Sql, userId: string, checkedHash: string): Promise<void> {
  await sql(
    `WITH marked AS (
       UPDATE users SET password_checked_at = now() WHERE id = $1 AND hashed_password = $2 RETURNING id)
     SELECT id FROM marked`,
    [userId, checkedHash],
  );
}

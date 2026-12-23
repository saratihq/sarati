import { liveAccountSql } from '../../accounts/deleted-user';
import { noticeTo, ownAddressSql } from '../../accounts/own-address';
import { ADMISSION_LOCK_SPACE } from '../../database/advisory-lock-spaces';
import type { Sql } from '../../database/sql-port';
import { emitAccountEvent } from '../account-events';
import { TWO_STEP_SETUP_TTL_MS } from '../limits';
import { clearSignInFailures, secondFactorKeyOf, type SecondFactorTurn } from '../local/sign-in-failures';
import type { IssuedSession } from '../sessions/issued-session';
import { sessionEnded } from '../sessions/session-principal';
import { endOtherSessions, holdKeptSession, revokeSessions } from '../sessions/session-rows';
import { backupCodeHash, backupCodeOf, newBackupCodes, shownBackupCode } from './backup-codes';
import { matchingTotpStep, newTotpSecret } from './totp';

/** A second factor as a person gives it: a code from their authenticator app, or one of their backup codes. */
export type SecondFactor = { totp: string } | { backupCode: string };

/** A second factor's judgement: it proved the account, it did not, the account's authenticator secret cannot be read with this instance's key, or the account has two-step verification off. */
export type Proof = 'proven' | 'wrong' | 'unreadable' | 'off';

/** An authenticator secret as stored, sealed, and opened again; null when it cannot be read. */
export interface SecretSeal {
  seal(secret: string): string;
  open(sealed: string): string | null;
}

/** Why a writer wrote nothing: the account was deleted, or the session it keeps has ended. */
export type Unwritten = 'account_deleted' | 'session_ended';

/** What a writer wrote, and the account's address to tell, null while that address is not its own. */
export interface Written<T> {
  done: T;
  mailTo: string | null;
}

const setUpWithinS = TWO_STEP_SETUP_TTL_MS / 1000;

/** SQL true while the account `userSql` has two-step verification on. */
export function enrolledSql(userSql: string): string {
  return `EXISTS (SELECT 1 FROM user_totp factor WHERE factor.user_id = ${userSql} AND factor.confirmed_at IS NOT NULL)`;
}

/** Whether `userId` has two-step verification on. */
export async function isEnrolled(sql: Sql, userId: string): Promise<boolean> {
  const [row] = await sql<{ enrolled: boolean }>(`SELECT ${enrolledSql('$1::uuid')} AS enrolled`, [userId]);
  return row?.enrolled ?? false;
}

/** Whether `userId` has two-step verification on, and how many of its backup codes are unused. */
export async function twoStepStatus(
  sql: Sql,
  userId: string,
): Promise<{ on: boolean; backup_codes_left: number }> {
  const [row] = await sql<{ enrolled: boolean; codes_left: number }>(
    `SELECT ${enrolledSql('$1::uuid')} AS enrolled,
            (SELECT count(*)::int FROM user_backup_codes WHERE user_id = $1 AND used_at IS NULL) AS codes_left`,
    [userId],
  );
  return { on: row?.enrolled ?? false, backup_codes_left: row?.codes_left ?? 0 };
}

/** Whether `factor` can be judged for `userId` at all, read before its code is counted: `off` while two-step is off, `unreadable` for an authenticator code once its secret cannot be read. */
export async function factorReadiness(
  sql: Sql,
  userId: string,
  factor: SecondFactor,
  seal: SecretSeal,
): Promise<'ready' | 'unreadable' | 'off'> {
  const [row] = await sql<{ secret_enc: string }>(
    `SELECT secret_enc FROM user_totp WHERE user_id = $1 AND confirmed_at IS NOT NULL`,
    [userId],
  );
  if (!row) return 'off';
  return 'totp' in factor && seal.open(row.secret_enc) === null ? 'unreadable' : 'ready';
}

/** Judge `factor` for the account `turn` counted it against, in the caller's transaction: an authenticator code proves a step later than the last one proven, and a backup code is spent, each in one statement under its row, so each proves once; a code that proves it clears the count its turn was taken from. The one judge of a second factor (constitution row 33). */
export async function proveSecondFactor(
  sql: Sql,
  turn: SecondFactorTurn,
  factor: SecondFactor,
  seal: SecretSeal,
  atMs = Date.now(),
): Promise<Proof> {
  const { userId } = turn;
  const [held] = await sql<{ secret_enc: string; last_step: string }>(
    `SELECT secret_enc, last_step FROM user_totp WHERE user_id = $1 AND confirmed_at IS NOT NULL`,
    [userId],
  );
  if (!held) return 'off';
  let proven: unknown[];
  if ('backupCode' in factor) {
    const code = backupCodeOf(factor.backupCode);
    if (code === null) return 'wrong';
    proven = await sql(
      `WITH spent AS (
         UPDATE user_backup_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id)
       SELECT id FROM spent`,
      [userId, backupCodeHash(userId, code)],
    );
  } else {
    const secret = seal.open(held.secret_enc);
    if (secret === null) return 'unreadable';
    const step = matchingTotpStep(secret, factor.totp, atMs, Number(held.last_step));
    if (step === null) return 'wrong';
    proven = await sql(
      `WITH proven AS (
         UPDATE user_totp SET last_step = $2 WHERE user_id = $1 AND confirmed_at IS NOT NULL AND last_step < $2 RETURNING 1)
       SELECT 1 FROM proven`,
      [userId, step],
    );
  }
  if (proven.length === 0) return 'wrong';
  await clearSignInFailures(sql, turn.key);
  return 'proven';
}

interface LockedAccount {
  email: string;
  mailTo: string | null;
  kept: boolean;
}

// Row 20: the admission lock, the live account's row, then the session to keep, held while it is still accepted.
async function lockAccount(
  sql: Sql,
  userId: string,
  openSignup: boolean,
  keepSessionId: string | null = null,
): Promise<LockedAccount | null> {
  await sql('SELECT pg_advisory_xact_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
  const [account] = await sql<{ email: string; owns_address: boolean }>(
    `SELECT u.email, ${ownAddressSql('u', '$2')} AS owns_address FROM users u
      WHERE u.id = $1 AND ${liveAccountSql('u')} FOR NO KEY UPDATE OF u`,
    [userId, openSignup],
  );
  if (!account) return null;
  const kept = keepSessionId === null || (await holdKeptSession(sql, userId, keepSessionId));
  return { email: account.email, mailTo: noticeTo(account.email, account.owns_address), kept };
}

// Its count of wrong codes at sign-in goes too, so a new authenticator never starts paused.
async function deleteFactors(sql: Sql, userId: string, secretKey: string): Promise<{ wasOn: boolean }> {
  const deleted = await sql(
    `WITH codes AS (DELETE FROM user_backup_codes WHERE user_id = $1),
          factor AS (DELETE FROM user_totp WHERE user_id = $1 AND confirmed_at IS NOT NULL RETURNING 1)
     SELECT 1 FROM factor`,
    [userId],
  );
  if (deleted.length === 0) return { wasOn: false };
  await clearSignInFailures(sql, secondFactorKeyOf(secretKey, userId));
  return { wasOn: true };
}

async function writeBackupCodes(sql: Sql, userId: string): Promise<string[]> {
  const codes = newBackupCodes();
  await sql(
    `WITH gone AS (DELETE FROM user_backup_codes WHERE user_id = $1),
          made AS (INSERT INTO user_backup_codes (id, user_id, code_hash)
                   SELECT gen_random_uuid(), $1, unnest($2::text[]) RETURNING 1)
     SELECT count(*) FROM made`,
    [userId, codes.map((code) => backupCodeHash(userId, code))],
  );
  return codes.map(shownBackupCode);
}

/** Begin turning two-step on for `userId`, in the caller's transaction: a new authenticator secret, sealed, replacing only one never confirmed; the secret, and the address its account holds, to label it with. */
export async function startTwoStep(
  sql: Sql,
  userId: string,
  seal: SecretSeal,
  openSignup: boolean,
): Promise<{ secret: string; email: string } | 'already_on' | Unwritten> {
  const account = await lockAccount(sql, userId, openSignup);
  if (!account) return 'account_deleted';
  const secret = newTotpSecret();
  const started = await sql(
    `WITH started AS (
       INSERT INTO user_totp AS t (user_id, secret_enc, confirmed_at, last_step, created_at)
       VALUES ($1, $2, NULL, 0, now())
       ON CONFLICT (user_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, last_step = 0, created_at = now()
        WHERE t.confirmed_at IS NULL
       RETURNING 1)
     SELECT 1 FROM started`,
    [userId, seal.seal(secret)],
  );
  return started.length > 0 ? { secret, email: account.email } : 'already_on';
}

/** Turn two-step on for `userId` with the first code of the secret {@link startTwoStep} gave, in the caller's transaction, under the admission lock and its row, while the session that asks is still accepted: its backup codes, shown once, and that session under its new id, every other one ended. */
export async function confirmTwoStep(
  sql: Sql,
  input: {
    userId: string;
    code: string;
    keepSessionId: string;
    seal: SecretSeal;
    secretKey: string;
    openSignup: boolean;
    atMs?: number;
  },
): Promise<
  | Written<{ backupCodes: string[]; kept: IssuedSession }>
  | 'already_on'
  | 'off'
  | 'wrong'
  | 'unreadable'
  | Unwritten
> {
  const { userId, keepSessionId } = input;
  const account = await lockAccount(sql, userId, input.openSignup, keepSessionId);
  if (!account) return 'account_deleted';
  if (!account.kept) return 'session_ended';
  const [setUp] = await sql<{ secret_enc: string; confirmed: boolean }>(
    `SELECT secret_enc, confirmed_at IS NOT NULL AS confirmed FROM user_totp
      WHERE user_id = $1 AND (confirmed_at IS NOT NULL OR created_at > now() - make_interval(secs => $2))`,
    [userId, setUpWithinS],
  );
  if (!setUp) return 'off';
  if (setUp.confirmed) return 'already_on';
  const secret = input.seal.open(setUp.secret_enc);
  if (secret === null) return 'unreadable';
  const step = matchingTotpStep(secret, input.code, input.atMs ?? Date.now(), 0);
  if (step === null) return 'wrong';
  const confirmed = await sql(
    `WITH confirmed AS (
       UPDATE user_totp SET confirmed_at = now(), last_step = $2 WHERE user_id = $1 AND confirmed_at IS NULL RETURNING 1)
     SELECT 1 FROM confirmed`,
    [userId, step],
  );
  if (confirmed.length === 0) return 'off';
  const backupCodes = await writeBackupCodes(sql, userId);
  const others = await endOtherSessions(sql, {
    userId,
    keep: keepSessionId,
    reason: 'others_revoked',
    secretKey: input.secretKey,
  });
  if (!others) throw sessionEnded();
  await emitAccountEvent(sql, userId, 'user.two_step_enabled', {});
  return { done: { backupCodes, kept: others.kept }, mailTo: account.mailTo };
}

/** Replace the backup codes of the account `turn` counted `factor` against, once it proves it, in the caller's transaction, under the admission lock and its row; the new codes, shown once. */
export async function regenerateBackupCodes(
  sql: Sql,
  turn: SecondFactorTurn,
  factor: SecondFactor,
  seal: SecretSeal,
  openSignup: boolean,
): Promise<Written<string[]> | Exclude<Proof, 'proven'> | Unwritten> {
  const account = await lockAccount(sql, turn.userId, openSignup);
  if (!account) return 'account_deleted';
  const proof = await proveSecondFactor(sql, turn, factor, seal);
  if (proof !== 'proven') return proof;
  const backupCodes = await writeBackupCodes(sql, turn.userId);
  await emitAccountEvent(sql, turn.userId, 'user.backup_codes_regenerated', {});
  return { done: backupCodes, mailTo: account.mailTo };
}

/** Turn two-step off for `userId`, in the caller's transaction, under the admission lock and its row, as it stands there: while it is on, once `proving`'s factor, counted by its turn, proves it — its authenticator and backup codes deleted, and its count at sign-in with them; while a set-up is begun and no factor is given, that set-up discarded. */
export async function turnOffTwoStep(
  sql: Sql,
  userId: string,
  seal: SecretSeal,
  proving: { turn: SecondFactorTurn; factor: SecondFactor } | null,
  env: { secretKey: string; openSignup: boolean },
): Promise<
  Written<'turned_off'> | 'set_up_discarded' | 'needs_factor' | Exclude<Proof, 'proven'> | Unwritten
> {
  const account = await lockAccount(sql, userId, env.openSignup);
  if (!account) return 'account_deleted';
  const [held] = await sql<{ confirmed: boolean }>(
    `SELECT confirmed_at IS NOT NULL AS confirmed FROM user_totp WHERE user_id = $1`,
    [userId],
  );
  if (!held || (!held.confirmed && proving)) return 'off';
  if (!held.confirmed) {
    await sql(
      `WITH discarded AS (DELETE FROM user_totp WHERE user_id = $1 AND confirmed_at IS NULL RETURNING 1)
       SELECT 1 FROM discarded`,
      [userId],
    );
    return 'set_up_discarded';
  }
  if (!proving) return 'needs_factor';
  const proof = await proveSecondFactor(sql, proving.turn, proving.factor, seal);
  if (proof !== 'proven') return proof;
  await deleteFactors(sql, userId, env.secretKey);
  await emitAccountEvent(sql, userId, 'user.two_step_disabled', { via: 'user' });
  return { done: 'turned_off', mailTo: account.mailTo };
}

/** Turn two-step off for `userId` from the machine running the instance, in the caller's transaction, under the admission lock and its row: its authenticator and backup codes deleted, every session ended, and its count of wrong codes, kept under `secretKey`, cleared; how many sessions ended, or `already_off`. */
export async function resetTwoStepByOperator(
  sql: Sql,
  userId: string,
  secretKey: string,
  openSignup: boolean,
): Promise<Written<{ sessionsEnded: number }> | 'already_off' | 'account_deleted'> {
  const account = await lockAccount(sql, userId, openSignup);
  if (!account) return 'account_deleted';
  if (!(await deleteFactors(sql, userId, secretKey)).wasOn) return 'already_off';
  const sessionsEnded = await revokeSessions(sql, userId, 'operator');
  await emitAccountEvent(sql, userId, 'user.two_step_disabled', { via: 'operator' });
  return { done: { sessionsEnded }, mailTo: account.mailTo };
}

/** Delete every two-step set-up never confirmed within {@link TWO_STEP_SETUP_TTL_MS}. */
export async function sweepTwoStepSetUps(sql: Sql): Promise<void> {
  await sql(
    `WITH swept AS (
       DELETE FROM user_totp WHERE confirmed_at IS NULL AND created_at < now() - make_interval(secs => $1) RETURNING 1)
     SELECT count(*) FROM swept`,
    [setUpWithinS],
  );
}

import type { Sql } from '../database/sql-port';
import { takesMail } from '../mail/recipient';
import { liveAccountSql } from './deleted-user';

/** SQL true while the account `p` holds `address` confirmed: at it in any letter case (`ix_users_confirmed_email`), or, while `openSignup` (SQL boolean) is on, live at the mailbox `canonical_email` reads it as (constitution row 20). */
export const confirmedAtSql = (p: string, address: string, openSignup: string): string =>
  `(${p}.email_verified AND (lower(${p}.email) = lower(${address})
     OR (${openSignup} AND ${p}.deleted_at IS NULL AND canonical_email(${p}.email) = canonical_email(${address}))))`;

/** SQL true while the account `u`'s address is its own: it holds it confirmed, or, live, an invite vouched for it while the instance sent no mail and no other account holds it confirmed as {@link confirmedAtSql} reads it (constitution rows 20 and 29). */
export const ownAddressSql = (u: string, openSignup: string): string =>
  `(${u}.email_verified OR (${u}.email_vouched AND ${u}.deleted_at IS NULL AND NOT EXISTS (
     SELECT 1 FROM users holder WHERE holder.id <> ${u}.id AND ${confirmedAtSql('holder', `${u}.email`, openSignup)})))`;

/** Where a notice to an account goes: `email` while it is the account's own (`owns`, as {@link ownAddressSql} reads it) and can get mail, else null (constitution row 20). */
export const noticeTo = (email: string, owns: boolean): string | null =>
  owns && takesMail(email) ? email : null;

/** The address a notice to the live account `userId` goes to under `openSignup`, as {@link noticeTo} decides it. */
export async function noticeAddressOf(sql: Sql, userId: string, openSignup: boolean): Promise<string | null> {
  const [account] = await sql<{ email: string; owns: boolean }>(
    `SELECT u.email, ${ownAddressSql('u', '$2')} AS owns FROM users u WHERE u.id = $1 AND ${liveAccountSql('u')}`,
    [userId, openSignup],
  );
  return account ? noticeTo(account.email, account.owns) : null;
}

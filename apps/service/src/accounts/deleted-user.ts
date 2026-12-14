/** The name a deleted account shows wherever it is joined. */
export const DELETED_USER_NAME = 'Deleted user';

/** SQL for the reserved (RFC 2606), unconfirmed address a finished tombstone `alias` holds. */
export function placeholderEmailSql(alias: string): string {
  return `'deleted-' || ${alias}.id || '@deleted.invalid'`;
}

/** The placeholder address of the tombstone `id`, as {@link placeholderEmailSql} writes it. */
export function placeholderEmail(id: string): string {
  return `deleted-${id}@deleted.invalid`;
}

/** SQL for the email a users row `alias` shows: none once its account is deleted. */
export function shownEmailSql(alias: string): string {
  return `CASE WHEN ${alias}.deleted_at IS NULL THEN ${alias}.email END`;
}

/** SQL true while the account `alias` is live: a door that reads a users row itself asks this, as `liveUserById` does. */
export function liveAccountSql(alias: string): string {
  return `${alias}.deleted_at IS NULL`;
}

/** The refusal a door gives a deleted account it reached by email or id. */
export const ACCOUNT_DELETED = 'This account has been deleted.';

/** `former` with the address an account moves away from added only if it held it confirmed: every one lower-cased and kept once, until its deletion's finish scrubs them (constitution row 29). */
export function withFormerEmail(
  former: string[] | null,
  left: { email: string; confirmed: boolean },
): string[] | null {
  if (!left.confirmed) return former;
  return [...new Set([...(former ?? []), left.email].map((email) => email.toLowerCase()))];
}

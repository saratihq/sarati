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

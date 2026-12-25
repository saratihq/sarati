import { createHash } from 'node:crypto';

/** The form a secret is stored in: its SHA-256. */
export function secretHash(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** The form a shared workspace's key, code or token is stored in (persisted): the first 64 hex characters of its SHA-512, which no SHA-256 can be made to equal, so a release that looks secrets up by theirs finds none (constitution row 24). */
export function teamSecretHash(secret: string): string {
  return createHash('sha512').update(secret, 'utf8').digest().subarray(0, 32).toString('hex');
}

/** A key, code or token as its workspace stores it: `personal`, or shared. */
export function storedSecret(secret: string, personal: boolean): string {
  return personal ? secretHash(secret) : teamSecretHash(secret);
}

/** A secret in each form one is stored in, as {@link storedAs} takes them. */
export const secretForms = (secret: string): [personal: string, shared: string] => [
  secretHash(secret),
  teamSecretHash(secret),
];

/** In SQL, whether `column` holds the secret whose {@link secretForms} are `param`, in the one form its workspace, `personal` or not, stores: a row in the other form is found by nobody. */
export function storedAs(column: string, personal: string, param: string): string {
  const forms = `${param}::text[]`;
  return `${column} = ANY(${forms}) AND ${column} = (${forms})[CASE WHEN ${personal} THEN 1 ELSE 2 END]`;
}

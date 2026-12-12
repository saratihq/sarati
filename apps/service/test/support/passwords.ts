import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Client } from 'pg';

/** The subjects of a reset code, the note to an account that signs in only through its identity provider, and the notices of a changed password and a paused sign-in. */
export const RESET_CODE_SUBJECT = 'Your Sarati code';
export const USE_PROVIDER_SUBJECT = 'How to sign in to Sarati';
export const PASSWORD_CHANGED_SUBJECT = 'Your Sarati password changed';
export const SIGN_IN_PAUSED_SUBJECT = 'Sign-in to your Sarati account is paused';

/** A password on the list this build bundles, in another letter case than the list holds it. */
export function breachedPassword(): string {
  const listed = readFileSync(join(__dirname, '..', '..', 'data', 'breached-passwords.txt'), 'utf8')
    .split('\n')
    .slice(1)
    .find((line) => /[a-z]/.test(line));
  if (!listed) throw new Error('the bundled breached-password list holds no password with a letter');
  return listed.toUpperCase();
}

/** Takes `userId`'s password away, gives it an identity at `issuer` when one is named, and a Clerk id when asked: an account made by single sign-on or by Clerk. */
export async function withoutPassword(
  db: Pick<Client, 'query'>,
  userId: string,
  { issuer = null, clerk = false }: { issuer?: string | null; clerk?: boolean } = {},
): Promise<void> {
  await db.query(
    `UPDATE users SET hashed_password = NULL, password_checked_at = NULL,
            clerk_user_id = CASE WHEN $2 THEN 'user_' || replace(gen_random_uuid()::text, '-', '') END
      WHERE id = $1`,
    [userId, clerk],
  );
  if (issuer) {
    await db.query(
      `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, NULL, now())`,
      [userId, issuer, `sub-${randomUUID()}`],
    );
  }
}

import { ACCOUNT_DELETED } from '../accounts/deleted-user';
import { writePassword } from '../auth/credentials';
import { BreachedPasswords } from '../auth/local/breached-passwords';
import { assertNewPassword } from '../auth/local/new-password';
import { PasswordBreaches } from '../auth/local/password-breaches';
import { PwnedPasswords } from '../auth/local/pwned-passwords';
import { MIN_PASSWORD_LENGTH, hashPassword } from '../auth/local/password';
import { environmentOf, pwnedPasswordsUrlOf, secretKeyOf } from '../config/env.config';
import { sqlOverClient } from '../database/sql-port';
import { accountByEmail, connectDatabase, fail, inTransaction, runCli } from './operator-cli';
import { promptHidden } from './prompt';

/**
 * Set a local account's password from the machine running the instance. Shell access to
 * the box IS the proof of ownership, which is why this needs no email and no running service.
 *
 *   pnpm auth:set-password owner@example.com
 */
async function main(): Promise<void> {
  const email = process.argv[2]?.trim();
  if (!email) {
    fail('Usage: pnpm auth:set-password <email>');
  }
  if (environmentOf(process.env) === 'production' && !process.env.SECRET_KEY) {
    fail('SECRET_KEY is not set — run this where the service runs, with its SECRET_KEY.');
  }
  const breaches = new PasswordBreaches(
    BreachedPasswords.load(),
    new PwnedPasswords(pwnedPasswordsUrlOf(process.env)),
  );

  const db = await connectDatabase();
  try {
    const sql = sqlOverClient(db);
    const user = await accountByEmail(sql, email, { deleted: 'refuse' });

    const password = await promptHidden(
      `New password for ${user.email} (min ${MIN_PASSWORD_LENGTH} chars): `,
    );
    await assertNewPassword(password, breaches);
    if (password !== (await promptHidden('Repeat it: '))) fail('Those did not match.');

    const hashed = await hashPassword(password);
    const written = await inTransaction(db, () =>
      writePassword(sql, {
        userId: user.id,
        hashedPassword: hashed,
        via: 'operator',
        keepSessionId: null,
        secretKey: secretKeyOf(process.env),
      }),
    );
    if (!written) fail(ACCOUNT_DELETED);
    process.stdout.write(`\nPassword updated for ${user.email}. Every session was signed out.\n`);
  } finally {
    await db.end();
  }
}

runCli(main);

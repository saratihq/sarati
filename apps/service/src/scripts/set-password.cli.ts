import { ACCOUNT_DELETED } from '../accounts/deleted-user';
import { writePassword } from '../auth/credentials';
import { MIN_PASSWORD_LENGTH, hashPassword } from '../auth/local/password';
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

  const db = await connectDatabase();
  try {
    const sql = sqlOverClient(db);
    const user = await accountByEmail(sql, email, { deleted: 'refuse' });

    const password = await promptHidden(
      `New password for ${user.email} (min ${MIN_PASSWORD_LENGTH} chars): `,
    );
    if (password.length < MIN_PASSWORD_LENGTH) {
      fail(`Too short — use at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    if (password !== (await promptHidden('Repeat it: '))) fail('Those did not match.');

    const hashed = await hashPassword(password);
    const written = await inTransaction(db, () => writePassword(sql, user.id, hashed, 'operator'));
    if (!written) fail(ACCOUNT_DELETED);
    process.stdout.write(`\nPassword updated for ${user.email}. Every session was signed out.\n`);
  } finally {
    await db.end();
  }
}

runCli(main);

import { ACCOUNT_DELETED, liveAccountSql } from '../accounts/deleted-user';
import { MIN_PASSWORD_LENGTH, hashPassword } from '../auth/local/password';
import { sqlOverClient } from '../database/sql-port';
import { accountByEmail, connectDatabase, fail, runCli } from './operator-cli';
import { promptHidden } from './prompt';

/**
 * Set a local account's password from the machine running the instance. Shell access to
 * the box IS the proof of ownership, which is why this needs no email and no running service.
 *
 *   pnpm auth:set-password owner@example.com
 */
async function main(): Promise<void> {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) {
    fail('Usage: pnpm auth:set-password <email>');
  }

  const db = await connectDatabase();
  try {
    const user = await accountByEmail(sqlOverClient(db), email, { deleted: 'refuse' });

    const password = await promptHidden(`New password for ${email} (min ${MIN_PASSWORD_LENGTH} chars): `);
    if (password.length < MIN_PASSWORD_LENGTH) {
      fail(`Too short — use at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    if (password !== (await promptHidden('Repeat it: '))) fail('Those did not match.');

    const updated = await db.query(
      `UPDATE users u SET hashed_password = $1, updated_at = now() WHERE u.id = $2 AND ${liveAccountSql('u')}`,
      [await hashPassword(password), user.id],
    );
    if (updated.rowCount === 0) fail(ACCOUNT_DELETED);
    process.stdout.write(`\nPassword updated for ${email}. Existing sessions keep working.\n`);
  } finally {
    await db.end();
  }
}

runCli(main);

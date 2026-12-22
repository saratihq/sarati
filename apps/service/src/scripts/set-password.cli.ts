import { ACCOUNT_DELETED } from '../accounts/deleted-user';
import { writePassword } from '../auth/credentials';
import { BreachedPasswords } from '../auth/local/breached-passwords';
import { assertNewPassword } from '../auth/local/new-password';
import { PasswordBreaches } from '../auth/local/password-breaches';
import { PwnedPasswords } from '../auth/local/pwned-passwords';
import { MIN_PASSWORD_LENGTH, hashPassword } from '../auth/local/password';
import { environmentOf, openSignupOf, pwnedPasswordsUrlOf, secretKeyOf } from '../config/env.config';
import { ADMISSION_LOCK_SPACE } from '../database/advisory-lock-spaces';
import { sqlOverClient } from '../database/sql-port';
import {
  accountOf,
  assertPasswordSignsIn,
  connectDatabase,
  fail,
  handOver,
  inTransaction,
  runCli,
  type HandedOver,
} from './operator-cli';
import { promptHidden } from './prompt';

/**
 * Set a local account's password from the machine running the instance. Shell access to
 * the box IS the proof of ownership, which is why this needs no email and no running service.
 *
 *   pnpm auth:set-password owner@example.com
 */
async function main(): Promise<void> {
  const who = process.argv[2]?.trim();
  if (!who) {
    fail('Usage: pnpm auth:set-password <email|account id>');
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
    const user = await accountOf(sql, who, { deleted: 'refuse' });
    assertPasswordSignsIn(user);
    if (user.email_vouched) {
      process.stdout.write(
        `${user.email} is only vouched for by an invite, never proven. Setting its password hands it over: every provider connected to it and every agent signed in to it is disconnected, and every API key of it revoked, so the password you set is its only way in. If whoever asked didn't make this account, stop now and delete it instead: sarati-delete-account ${user.id}\n`,
      );
    }

    const password = await promptHidden(
      `New password for ${user.email} (min ${MIN_PASSWORD_LENGTH} chars): `,
    );
    await assertNewPassword(password, breaches);
    if (password !== (await promptHidden('Repeat it: '))) fail('Those did not match.');

    const hashed = await hashPassword(password);
    const outcome = await inTransaction(db, async () => {
      await sql('SELECT pg_advisory_xact_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
      const held = await accountOf(sql, user.id, { deleted: 'answer', lock: true });
      if (!held.live) return null;
      assertPasswordSignsIn(held);
      const written = await writePassword(sql, {
        userId: user.id,
        hashedPassword: hashed,
        via: 'operator',
        keepSessionId: null,
        secretKey: secretKeyOf(process.env),
        openSignup: openSignupOf(process.env),
      });
      return written ? { ended: await handOver(sql, user.id) } : null;
    });
    if (!outcome) fail(ACCOUNT_DELETED);
    process.stdout.write(
      `\nPassword updated for ${user.email}. Every session was signed out.${endedLine(outcome.ended)}\n`,
    );
  } finally {
    await db.end();
  }
}

function endedLine(ended: HandedOver | null): string {
  if (!ended) return '';
  const providers = ended.issuers.length > 0 ? ended.issuers.join(', ') : 'none';
  return ` Disconnected: ${providers}. Agents disconnected: ${ended.agents}. API keys revoked: ${ended.keys}.`;
}

runCli(main);

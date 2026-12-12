import { revokeSessions } from '../auth/sessions/session-rows';
import { sqlOverClient } from '../database/sql-port';
import { accountOf, connectDatabase, fail, inTransaction, runCli } from './operator-cli';

const USAGE = 'Usage: pnpm auth:sign-out <email|account id>';

// `pnpm auth:sign-out …`: shell access to the box is the operator's authority to end an account's sessions.
async function main(): Promise<void> {
  const [who, ...extra] = process.argv.slice(2);
  if (!who || extra.length > 0) fail(USAGE);

  const db = await connectDatabase();
  try {
    const sql = sqlOverClient(db);
    const ended = await inTransaction(db, async () => {
      const account = await accountOf(sql, who.trim(), { deleted: 'refuse', lock: true });
      return { account, count: await revokeSessions(sql, account.id, 'operator') };
    });
    process.stdout.write(
      `Signed out ${ended.account.email} everywhere: ${ended.count} session(s) ended. Each device signs in again on its next request.\n`,
    );
  } finally {
    await db.end();
  }
}

runCli(main);

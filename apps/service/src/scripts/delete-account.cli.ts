import type { Client } from 'pg';

import {
  AccountGone,
  deletionFinished,
  judgeDeletion,
  markDeletion,
  type DeletionPlan,
} from '../accounts/account-deletion.sql';
import { openSignupOf } from '../config/env.config';
import { sqlOverClient, type Sql } from '../database/sql-port';
import { accountOf, connectDatabase, fail, runCli } from './operator-cli';
import { promptLine } from './prompt';

const USAGE = 'Usage: pnpm auth:delete-account <email|account id>';
const WAIT_MS = 5 * 60_000;
const POLL_MS = 2_000;

// `pnpm auth:delete-account …`: shell access to the box is the operator's authority; the request's sender is verified first (see the docs).
async function main(): Promise<void> {
  const [who, ...extra] = process.argv.slice(2);
  if (!who || extra.length > 0) fail(USAGE);

  const db = await connectDatabase();
  try {
    const sql = sqlOverClient(db);
    const account = await accountOf(sql, who.trim(), { deleted: 'answer' });
    if (account.live) await confirmAndMark(db, sql, account.id);
    else process.stdout.write(`Account ${account.id} is already being deleted.\n`);
    await waitForFinish(sql, account.id);
  } finally {
    await db.end();
  }
}

async function confirmAndMark(db: Client, sql: Sql, userId: string): Promise<void> {
  const plan = await judgeDeletion(sql, userId, false);
  describe(plan);
  if (plan.blockers.length > 0) refuse(plan);

  const typed = (await promptLine(`Type ${plan.email} to delete this account: `)).trim();
  if (!typed) fail('\nNothing was typed; nothing was deleted.');
  if (typed.toLowerCase() !== plan.email.trim().toLowerCase())
    fail('That is not the email of this account; nothing was deleted.');

  await db.query('BEGIN');
  try {
    const marked = await markDeletion(sql, userId, openSignupOf(process.env));
    if (marked.blockers.length > 0) {
      await db.query('ROLLBACK');
      refuse(marked);
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    if (err instanceof AccountGone) fail(err.message);
    throw err;
  }
  process.stdout.write(`Marked: account ${userId} is refused everywhere from now on.\n`);
}

function describe(plan: DeletionPlan): void {
  const out = (line: string): boolean => process.stdout.write(`${line}\n`);
  out(`Account ${plan.user_id} (${plan.email})`);
  for (const ws of plan.own_workspaces) {
    out(
      ws.personal
        ? `  deletes its personal workspace's ${ws.workflows} workflow(s), ${ws.connections} connection(s), runs and history`
        : `  deletes "${ws.name}", where it is the only member, with ${ws.workflows} workflow(s)`,
    );
  }
  for (const left of plan.leaves) {
    const passes =
      left.workflows > 0 && left.passes_to
        ? `; its ${left.workflows} workflow(s) there pass to ${left.passes_to}`
        : '';
    out(`  leaves "${left.name}" (${left.role}), where what it made stays as Deleted user${passes}`);
  }
}

function refuse(plan: DeletionPlan): never {
  fail(['It cannot be deleted yet:', ...plan.blockers.map((b) => `  - ${b.message}`)].join('\n'));
}

async function waitForFinish(sql: Sql, userId: string): Promise<void> {
  const until = Date.now() + WAIT_MS;
  process.stdout.write('Waiting for the service to finish the deletion');
  while (Date.now() < until) {
    if (await deletionFinished(sql, userId)) {
      process.stdout.write(`\nAccount ${userId} is deleted.\n`);
      return;
    }
    process.stdout.write('.');
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  process.stdout.write(`\nMarked; the service finishes it (see its log for account ${userId}).\n`);
}

runCli(main);

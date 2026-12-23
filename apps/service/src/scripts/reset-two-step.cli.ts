import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { ACCOUNT_DELETED } from '../accounts/deleted-user';
import { resetTwoStepByOperator } from '../auth/two-step/second-factors';
import { errorMessage } from '../common/error-message';
import {
  assertMailOrigin,
  DEFAULT_CLIENT_ORIGIN,
  environmentOf,
  mailTransportOf,
  openSignupOf,
  secretKeyOf,
} from '../config/env.config';
import { sqlOverClient } from '../database/sql-port';
import { twoStepDisabledMail } from '../mail/templates/two-step';
import { mailerFor } from '../mail/transports';
import { accountOf, connectDatabase, fail, inTransaction, runCli } from './operator-cli';

const USAGE = 'Usage: pnpm auth:reset-two-step <email|account id>';

// The reset has committed by now, so a notice that cannot go out is reported, never a failure.
async function notify(to: string, userId: string): Promise<string> {
  try {
    const production = environmentOf(process.env) === 'production';
    const frontendUrl = process.env.FRONTEND_URL || DEFAULT_CLIENT_ORIGIN;
    assertMailOrigin(frontendUrl);
    const receipt = await mailerFor({
      mailTransport: mailTransportOf(process.env, production),
      frontendUrl,
    }).send(
      { purpose: 'two_step_disabled', ref: userId, to, idempotencyKey: `two_step_disabled:${randomUUID()}` },
      () => twoStepDisabledMail({ by: 'operator', frontendUrl }),
    );
    return receipt.sent
      ? 'They were emailed that it is off.'
      : 'No email transport is configured, so they were not emailed.';
  } catch (err) {
    return `They could not be emailed: ${errorMessage(err)}`;
  }
}

// `pnpm auth:reset-two-step …`: shell access to the box is the operator's authority to turn off the two-step verification of someone who lost their authenticator and backup codes.
async function main(): Promise<void> {
  const [who, ...extra] = process.argv.slice(2);
  if (!who || extra.length > 0) fail(USAGE);
  if (environmentOf(process.env) === 'production' && !process.env.SECRET_KEY) {
    fail('SECRET_KEY is not set — run this where the service runs, with its SECRET_KEY.');
  }
  Logger.overrideLogger(false);

  const db = await connectDatabase();
  try {
    const sql = sqlOverClient(db);
    const account = await accountOf(sql, who.trim(), { deleted: 'refuse' });
    const reset = await inTransaction(db, () =>
      resetTwoStepByOperator(sql, account.id, secretKeyOf(process.env), openSignupOf(process.env)),
    );
    if (reset === 'account_deleted') fail(ACCOUNT_DELETED);
    if (reset === 'already_off') {
      process.stdout.write(`Two-step verification is already off for ${account.email}. Nothing changed.\n`);
      return;
    }
    process.stdout.write(
      `Turned off two-step verification for ${account.email}: its authenticator and backup codes are deleted, and ${reset.done.sessionsEnded} session(s) ended. They sign in without a code now, and can turn it on again in Settings.\n`,
    );
    const told = reset.mailTo
      ? await notify(reset.mailTo, account.id)
      : 'Their address is not confirmed or gets no mail, so they were not emailed.';
    process.stdout.write(`${told}\n`);
  } finally {
    await db.end();
  }
}

runCli(main);

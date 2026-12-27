import { createHash } from 'node:crypto';

import { errorMessage } from '../common/error-message';
import { environmentOf, mailTransportOf } from '../config/env.config';
import { type BackupReport, backupMail } from '../mail/templates/backup';
import { mailerFor } from '../mail/transports';
import { type BackupState, emailDue, saveState } from './state';

/** Send every email that is due; one the mail provider doesn't take stays due. */
export async function sendDue(
  state: BackupState,
  env: Record<string, string | undefined>,
  now: Date,
  log: (line: string) => void,
): Promise<void> {
  const problems = Object.values(state.problems).filter((problem) => emailDue(problem, now));
  if (state.notices.length + problems.length === 0) return;

  const send = senderOf(state, env, log);
  for (const notice of [...state.notices]) {
    if (!(await send(notice, null))) continue;
    state.notices = state.notices.filter((other) => other !== notice);
    await saveState(state);
  }
  for (const problem of problems) {
    if (!(await send(problem.report, problem.mailedAt ?? problem.since))) continue;
    problem.mailedAt = now.toISOString();
    await saveState(state);
  }
}

type Send = (report: BackupReport, repeatOf: string | null) => Promise<boolean>;

/** Sends one report to the address in `state`; answers whether the mail provider took it, and logs why not. */
export function senderOf(
  state: Pick<BackupState, 'install' | 'email'>,
  env: Record<string, string | undefined>,
  log: (line: string) => void,
): Send {
  const frontendUrl = env.FRONTEND_URL ?? '';
  const to = state.email;
  return async (report, repeatOf) => {
    const unsent = (why: string): false => {
      log(`"${report.subject}" was not emailed: ${why}.`);
      return false;
    };
    if (!to) return unsent('SARATI_BACKUP_EMAIL is not set');
    try {
      const mail = backupMail(report, repeatOf !== null, frontendUrl);
      const ref = createHash('sha256')
        .update(JSON.stringify([state.install, to, mail.text, repeatOf]))
        .digest('hex');
      const mailTransport = mailTransportOf(env, environmentOf(env) === 'production');
      const receipt = await mailerFor({ mailTransport, frontendUrl }).send(
        { purpose: 'backup', ref, to, idempotencyKey: `backup:${ref}` },
        () => mail,
      );
      return receipt.sent || unsent('no email transport is set up');
    } catch (err) {
      return unsent(errorMessage(err));
    }
  };
}

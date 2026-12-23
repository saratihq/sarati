import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { errorMessage } from '../common/error-message';
import type { EnvConfig } from '../config/env.config';
import { rawMutate, rawMutateReturning, rawQuery } from '../database/raw-query';
import { nodeById, type WorkflowIR } from '../ir/models';
import { cleanProviderText, MailError, MailRecipientRefused } from '../mail/mail-errors';
import { Mailer } from '../mail/mailer';
import type { MailContent } from '../mail/templates/letter';
import { DAILY_FAILURE_EMAILS, workflowFailedMail } from '../mail/templates/workflow-failed';
import { failedNodeIdOf } from '../runs/run-failure';
import {
  FailureEmailRecipients,
  type FailureRecipient,
  type WatchedWorkflow,
} from './failure-email-recipients';

/** The most of these emails one person gets in any 24 hours. */
export const FAILURE_EMAILS_PER_PERSON = 5;

/** How often one email is tried while no answer says whether it went out. */
export const FAILURE_EMAIL_TRIES = 3;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_HOURS = 7 * 24;
/** Longer than a send may take, so a try whose answer is still awaited is never made twice at once. */
const RETRY_AFTER = `interval '5 minutes'`;

const WAITING = `e.settled_at IS NULL AND e.tries < ${FAILURE_EMAIL_TRIES} AND e.user_id IS NOT NULL
  AND e.created_at > now() - interval '24 hours'`;

// Counted from its last try, as an email can be sent long after it was claimed.
const IN_THE_LAST_DAY = `COALESCE(tried_at, created_at) > now() - interval '24 hours'`;

/** SQL true for an alert somebody could be emailed about now: it failed within the day, more often than its last email said, and that one is a day or a week old. */
const DUE = `a.last_failed_at > now() - interval '24 hours' AND a.next_email_at <= now()
  AND a.failures > COALESCE((SELECT max(e.failures) FROM failure_emails e WHERE e.alert_id = a.id), 0)`;

const nextEmailAfter = (number: string): string =>
  `now() + CASE WHEN ${number} < ${DAILY_FAILURE_EMAILS} THEN interval '1 day' ELSE interval '7 days' END`;

type Claim = 'claimed' | 'nobody' | 'none_due' | 'day_full';

interface DueAlert extends WatchedWorkflow {
  alertId: string;
}

interface Waiting extends WatchedWorkflow {
  emailId: string;
  recipientId: string;
  tries: number;
  ready: boolean;
}

/** One try of one email, and what it says. */
interface Try {
  number: number;
  failures: number;
  first_failed_at: Date;
  last_failed_at: Date;
  last_run_id: string;
  workflow: string;
  environment: string;
  org: string | null;
}

interface LastRun {
  run_id: string;
  finished_at: Date | null;
  workflow_ir: WorkflowIR | null;
  steps: Array<Record<string, unknown>> | null;
}

/** Sends the emails that say a workflow failed, one at a time and with no lock held: each is claimed as a row first, so a stop between the two sends it again rather than never. */
@Injectable()
export class FailureEmailSender {
  private readonly logger = new Logger('FailureEmails');
  private toldHeldBackAt = 0;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly recipients: FailureEmailRecipients,
    private readonly mailer: Mailer,
  ) {}

  /** Sends what is owed until nothing is, `signal` aborts, `maxMs` passes or the provider sends nothing; what it leaves goes with a later call. */
  async send(signal: AbortSignal, maxMs: number): Promise<void> {
    const until = Date.now() + maxMs;
    await this.dropOld();
    while (!signal.aborted && !this.mailer.pause && Date.now() < until) {
      const waiting = await this.waiting();
      if (waiting.length === 0) {
        const claim = await this.claim();
        if (claim === 'day_full') await this.tellHeldBack();
        if (claim === 'day_full' || claim === 'none_due') return;
        continue;
      }
      // Nothing new is claimed while one waits for its next try, so a provider that is down is asked once every few minutes.
      const next = waiting.find((email) => email.ready);
      if (!next || !(await this.tryOne(next))) return;
    }
  }

  // An email counts toward the day's limits for a day, even once its workflow is gone.
  private async dropOld(): Promise<void> {
    await rawMutate(
      this.dataSource.manager,
      `DELETE FROM failure_emails WHERE id IN (
         SELECT e.id FROM failure_emails e
          WHERE NOT EXISTS (SELECT 1 FROM failure_alerts a WHERE a.id = e.alert_id) AND NOT (${IN_THE_LAST_DAY})
            FOR UPDATE SKIP LOCKED)`,
    );
  }

  /** Deletes every count and every record of an email, for an instance that sends none any more; each person's switches stay. */
  async forgetAll(): Promise<void> {
    await this.dataSource.query(`DELETE FROM failure_emails`);
    await this.dataSource.query(`DELETE FROM failure_alerts`);
  }

  private async waiting(): Promise<Waiting[]> {
    const rows = await rawQuery<{
      id: string;
      recipient_id: string;
      tries: number;
      ready: boolean;
      workflow_id: string;
      user_id: string | null;
      org_id: string | null;
    }>(
      this.dataSource.manager,
      `SELECT e.id, e.user_id AS recipient_id, e.tries, (e.tried_at IS NULL OR e.tried_at <= now() - ${RETRY_AFTER}) AS ready,
              w.id AS workflow_id, w.user_id, w.org_id
         FROM failure_emails e JOIN failure_alerts a ON a.id = e.alert_id JOIN workflows w ON w.id = a.workflow_id
        WHERE ${WAITING} ORDER BY e.created_at, e.id`,
    );
    return rows.map((row) => ({
      emailId: row.id,
      recipientId: row.recipient_id,
      tries: row.tries,
      ready: row.ready,
      id: row.workflow_id,
      userId: row.user_id,
      orgId: row.org_id,
    }));
  }

  // Claims the emails about one alert: a first failure before a repeat, then whichever has waited longest.
  private async claim(): Promise<Claim> {
    const [alert] = await this.due('LIMIT 1');
    if (!alert) return 'none_due';
    const people = await this.toEmail(alert);
    if (people.length === 0) {
      // Asked again in an hour: an address may be confirmed or a switch turned on by then.
      await rawMutate(
        this.dataSource.manager,
        `UPDATE failure_alerts SET next_email_at = now() + interval '1 hour' WHERE id = $1`,
        [alert.alertId],
      );
      return 'nobody';
    }
    const room = this.perDay - (await this.sentInTheLastDay());
    if (room <= 0) return 'day_full';
    // One statement, so a stop leaves both or neither, and an alert deleted meanwhile claims nothing.
    await rawQuery(
      this.dataSource.manager,
      `WITH alert AS (
         UPDATE failure_alerts SET emails = emails + 1, next_email_at = ${nextEmailAfter('emails + 1')} WHERE id = $1
         RETURNING id, emails
       ), claimed AS (
         INSERT INTO failure_emails (alert_id, user_id, number)
         SELECT alert.id, p.user_id, alert.emails FROM alert, unnest($2::uuid[]) AS p(user_id)
       )
       SELECT 1`,
      [alert.alertId, people.slice(0, room).map((person) => person.userId)],
    );
    return 'claimed';
  }

  private async due(limit = ''): Promise<DueAlert[]> {
    const rows = await rawQuery<{
      alert_id: string;
      id: string;
      user_id: string | null;
      org_id: string | null;
    }>(
      this.dataSource.manager,
      `SELECT a.id AS alert_id, w.id, w.user_id, w.org_id
         FROM failure_alerts a JOIN workflows w ON w.id = a.workflow_id
        WHERE ${DUE} ORDER BY a.emails > 0, a.next_email_at, a.id ${limit}`,
    );
    return rows.map((row) => ({
      alertId: row.alert_id,
      id: row.id,
      userId: row.user_id,
      orgId: row.org_id,
    }));
  }

  // Who hears of it now: whoever it goes to, but nobody who turned it off or has had their day's emails.
  private async toEmail(workflow: WatchedWorkflow): Promise<FailureRecipient[]> {
    const people = await this.recipients.of(workflow);
    const ids = people.map((person) => person.userId);
    const off = await this.recipients.offFor(ids, workflow.id);
    const full = await rawQuery<{ user_id: string }>(
      this.dataSource.manager,
      `SELECT user_id FROM failure_emails WHERE user_id = ANY($1::uuid[]) AND ${IN_THE_LAST_DAY}
        GROUP BY user_id HAVING count(*) >= ${FAILURE_EMAILS_PER_PERSON}`,
      [ids],
    );
    for (const { user_id: userId } of full) off.add(userId);
    return people.filter((person) => !off.has(person.userId));
  }

  private get perDay(): number {
    return this.config.get('env', { infer: true }).failureEmailsPerDay;
  }

  private async sentInTheLastDay(): Promise<number> {
    const [row] = await rawQuery<{ sent: number }>(
      this.dataSource.manager,
      `SELECT count(*)::int AS sent FROM failure_emails WHERE ${IN_THE_LAST_DAY}`,
    );
    return row?.sent ?? 0;
  }

  // Once a day, as otherwise nobody learns that workflows fail unheard of.
  private async tellHeldBack(): Promise<void> {
    if (Date.now() - this.toldHeldBackAt < DAY_MS) return;
    let held = 0;
    for (const alert of await this.due()) held += (await this.toEmail(alert)).length;
    this.toldHeldBackAt = Date.now();
    this.logger.warn(
      `${held} email(s) about failed workflows are held back: ${this.perDay} were sent in the last 24 hours, the most FAILURE_EMAILS_PER_DAY allows. This is said once a day.`,
    );
  }

  // One try; false when the provider sends nothing just now, so the call ends.
  private async tryOne(waiting: Waiting): Promise<boolean> {
    const { emailId } = waiting;
    const recipient = (await this.recipients.of(waiting)).find((p) => p.userId === waiting.recipientId);
    const off = await this.recipients.offFor([waiting.recipientId], waiting.id);
    if (!recipient || off.size > 0) {
      await this.close(emailId);
      return true;
    }
    const attempt = await this.begin(waiting);
    if (!attempt) return true;
    try {
      const content = await this.compose(waiting.id, recipient, attempt);
      await this.mailer.send(
        {
          purpose: 'workflow_failed',
          ref: emailId,
          to: recipient.to,
          idempotencyKey: `workflow_failed:${emailId}`,
        },
        () => content,
      );
      await this.settle(emailId);
      return true;
    } catch (err) {
      return this.failed(emailId, err);
    }
  }

  // Counts the try before it is made. What the email says is fixed at its first, since one that may have gone out is only ever repeated as it was.
  private async begin({ emailId, tries }: Waiting): Promise<Try | null> {
    const kept = (column: string): string => `CASE WHEN e.tries = 0 THEN a.${column} ELSE e.${column} END`;
    const [attempt] = await rawMutateReturning<Try>(
      this.dataSource.manager,
      `UPDATE failure_emails e
          SET tries = e.tries + 1, tried_at = now(), failures = ${kept('failures')}, first_failed_at = ${kept('first_failed_at')},
              last_failed_at = ${kept('last_failed_at')}, last_run_id = ${kept('last_run_id')}
         FROM failure_alerts a
         JOIN workflows w ON w.id = a.workflow_id
         JOIN environments env ON env.id = a.environment_id
         LEFT JOIN organizations o ON o.id = w.org_id
        WHERE a.id = e.alert_id AND e.id = $1 AND e.tries = $2 AND e.settled_at IS NULL
        RETURNING e.number, e.failures, e.first_failed_at, e.last_failed_at, e.last_run_id,
                  w.name AS workflow, env.name AS environment, o.name AS org`,
      [emailId, tries],
    );
    return attempt ?? null;
  }

  // The next one waits its day or week from when this one went out, which can be long after it was claimed.
  private async settle(emailId: string): Promise<void> {
    await this.close(emailId);
    await rawMutate(
      this.dataSource.manager,
      `UPDATE failure_alerts a SET next_email_at = ${nextEmailAfter('e.number')} FROM failure_emails e
        WHERE e.id = $1 AND a.id = e.alert_id`,
      [emailId],
    );
  }

  // Apart from the count's row, which a statement holding both could deadlock over.
  private async close(emailId: string): Promise<void> {
    await rawMutate(this.dataSource.manager, `UPDATE failure_emails SET settled_at = now() WHERE id = $1`, [
      emailId,
    ]);
  }

  private async failed(id: string, err: unknown): Promise<boolean> {
    if (err instanceof MailRecipientRefused) {
      await this.settle(id);
      return true;
    }
    if (err instanceof MailError) {
      // A try that surely sent nothing gives its number back, so an outage uses none up.
      if (err.surelyUnsent) {
        await rawMutate(
          this.dataSource.manager,
          `UPDATE failure_emails SET tries = tries - 1 WHERE id = $1 AND settled_at IS NULL`,
          [id],
        );
      }
      return false;
    }
    this.logger.error(`Could not email workflow_failed ${id}: ${cleanProviderText(errorMessage(err))}`);
    return true;
  }

  private async compose(workflowId: string, { as }: FailureRecipient, attempt: Try): Promise<MailContent> {
    const { frontendUrl, runHistoryMaxAgeHours: hours } = this.config.get('env', { infer: true });
    const [run] = await rawQuery<LastRun>(
      this.dataSource.manager,
      `SELECT r.run_id, r.finished_at, v.workflow_ir,
              (SELECT json_agg(json_build_object('node_id', s.node_id, 'status', s.status, 'continued', s.continued, 'error', s.error)
                               ORDER BY s.started_at, s.id)
                 FROM runtime_run_steps s WHERE s.run_id = r.id AND s.status = 'error') AS steps
         FROM runtime_runs r LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
        WHERE r.id = $1`,
      [attempt.last_run_id],
    );
    const failedAt = failedNodeIdOf(run?.steps ?? []);
    const step = failedAt && run?.workflow_ir ? nodeById(run.workflow_ir, failedAt)?.name : null;
    const goesSoon = hours > 0 && hours < WEEK_HOURS && run?.finished_at;
    return workflowFailedMail({
      workflowId,
      workflowName: attempt.workflow,
      environment: attempt.environment,
      failures: attempt.failures,
      firstFailedAt: attempt.first_failed_at,
      lastFailedAt: attempt.last_failed_at,
      step: step ?? null,
      run: run
        ? { id: run.run_id, keptUntil: goesSoon ? new Date(goesSoon.getTime() + hours * HOUR_MS) : null }
        : null,
      standsInAt: as === 'owner' ? attempt.org : null,
      number: attempt.number,
      frontendUrl,
    });
  }
}

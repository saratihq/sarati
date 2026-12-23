import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { forgetRefusedAddress, noteRefusedAddress } from '../accounts/refused-address';
import { errorMessage } from '../common/error-message';
import type { EnvConfig } from '../config/env.config';
import { rawMutate, rawMutateReturning, rawQuery } from '../database/raw-query';
import { sqlOver } from '../database/sql-port';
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

/** The most owners one email goes to while they stand in for its maker; the next one asks others. */
export const OWNERS_PER_EMAIL = 3;

/** How often one email is tried while no answer says that it went out. */
export const FAILURE_EMAIL_TRIES = 3;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_HOURS = 7 * 24;
/** How long nothing is sent once the provider took nothing, whoever it was for. */
const PROVIDER_PAUSE_MS = 5 * 60_000;
/** SQL true once an email may be tried: again after five minutes, longer than a send, so a try whose answer is still awaited is never made twice at once; for the last time after an hour, or six where the provider has answered nothing since ($1), so an outage doesn't use every try up. */
const MAY_TRY = `(e.tried_at IS NULL OR e.tried_at <= now() - CASE WHEN e.tries < 2 THEN interval '5 minutes'
  WHEN e.tried_at < $1 THEN interval '1 hour' ELSE interval '6 hours' END)`;

const waits = (e: string): string =>
  `${e}.settled_at IS NULL AND ${e}.tries < ${FAILURE_EMAIL_TRIES} AND ${e}.user_id IS NOT NULL AND ${e}.created_at > now() - interval '24 hours'`;

/** SQL true for an email the day's limits count: tried within 24 hours, which can be long after it was claimed, or still to be sent. */
const countsToday = (e: string): string =>
  `((${e}.tries > 0 AND ${e}.tried_at > now() - interval '24 hours') OR (${waits(e)}))`;

/** SQL true for an alert somebody could be emailed about now: it failed within the day, more often than its last email said, that one is a day or a week old and none is on its way. */
const DUE = `a.last_failed_at > now() - interval '24 hours' AND a.next_email_at <= now()
  AND a.failures > COALESCE((SELECT max(e.failures) FROM failure_emails e WHERE e.alert_id = a.id), 0)
  AND NOT EXISTS (SELECT 1 FROM failure_emails e WHERE e.alert_id = a.id AND ${waits('e')})`;

/** SQL for how many of the day's emails went to the maker of the workflow `w`, or to owners standing in for them. */
const MAKERS_TODAY = `(SELECT count(*) FROM failure_emails t
    LEFT JOIN failure_alerts ta ON ta.id = t.alert_id LEFT JOIN workflows tw ON tw.id = ta.workflow_id
   WHERE ${countsToday('t')} AND (t.user_id = w.user_id OR (tw.user_id = w.user_id AND tw.org_id IS NOT DISTINCT FROM w.org_id)))`;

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
  /** Whether it was tried before, even where that try no longer counts. */
  tried: boolean;
}

/** An email that didn't go out, and why. */
interface Trouble {
  waiting: Waiting;
  recipient: FailureRecipient;
  err: MailError;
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
  private providerPausedUntil = 0;
  /** When the provider last took a message or said why not this one. */
  private answeredAt = 0;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly recipients: FailureEmailRecipients,
    private readonly mailer: Mailer,
  ) {}

  /** Sends what is owed until nothing is, `signal` aborts, `maxMs` passes or the provider sends nothing; what it leaves goes with a later call. No email waits for another's next try. */
  async send(signal: AbortSignal, maxMs: number): Promise<void> {
    const until = Date.now() + maxMs;
    await this.dropOld();
    let doubt: Trouble | null = null;
    while (!signal.aborted && !this.providerPaused && Date.now() < until) {
      const next = await this.nextWaiting();
      if (!next || next.tried) {
        const claim = await this.claim();
        if (claim === 'claimed' || claim === 'nobody') continue;
        if (claim === 'day_full') await this.tellHeldBack();
        if (!next) break;
      }
      doubt = await this.tryOne(next, doubt);
    }
    if (doubt) await this.record(doubt, true);
  }

  private get providerPaused(): boolean {
    return this.mailer.pause !== null || Date.now() < this.providerPausedUntil;
  }

  // One that never went out counts for nothing; one that did counts toward the day's limits even once its workflow is gone.
  private async dropOld(): Promise<void> {
    await rawMutate(
      this.dataSource.manager,
      `DELETE FROM failure_emails WHERE id IN (
         SELECT e.id FROM failure_emails e
          WHERE NOT ${countsToday('e')}
            AND (e.tries = 0 OR NOT EXISTS (SELECT 1 FROM failure_alerts a WHERE a.id = e.alert_id))
            FOR UPDATE SKIP LOCKED)`,
    );
  }

  /** Deletes every count and every record of an email, for an instance that sends none any more; each person's switches stay. */
  async forgetAll(): Promise<void> {
    await this.dataSource.query(`DELETE FROM failure_emails`);
    await this.dataSource.query(`DELETE FROM failure_alerts`);
  }

  // The one to send next: never tried before tried, then whichever was tried or claimed longest ago.
  private async nextWaiting(): Promise<Waiting | null> {
    const [row] = await rawQuery<{
      id: string;
      recipient_id: string;
      tries: number;
      tried: boolean;
      workflow_id: string;
      user_id: string | null;
      org_id: string | null;
    }>(
      this.dataSource.manager,
      `SELECT e.id, e.user_id AS recipient_id, e.tries, e.tried_at IS NOT NULL AS tried, w.id AS workflow_id, w.user_id, w.org_id
         FROM failure_emails e JOIN failure_alerts a ON a.id = e.alert_id JOIN workflows w ON w.id = a.workflow_id
        WHERE ${waits('e')} AND ${MAY_TRY}
        ORDER BY e.tried_at NULLS FIRST, e.created_at, e.id LIMIT 1`,
      [new Date(this.answeredAt)],
    );
    if (!row) return null;
    return {
      emailId: row.id,
      recipientId: row.recipient_id,
      tries: row.tries,
      tried: row.tried,
      id: row.workflow_id,
      userId: row.user_id,
      orgId: row.org_id,
    };
  }

  // Claims the emails about one alert; its number and pace move only once one of them is tried.
  private async claim(): Promise<Claim> {
    const [alert] = await this.due('LIMIT 1');
    if (!alert) return 'none_due';
    const people = await this.toEmail(alert);
    if (people.length === 0) {
      // Asked again in an hour: an address may be confirmed or a switch turned on by then.
      await rawMutate(
        this.dataSource.manager,
        `UPDATE failure_alerts SET next_email_at = now() + interval '1 hour' WHERE id = $1 AND next_email_at <= now()`,
        [alert.alertId],
      );
      return 'nobody';
    }
    const room = this.perDay - (await this.sentInTheLastDay());
    if (room <= 0) return 'day_full';
    // One statement, so a stop leaves both or neither, and an alert deleted or claimed meanwhile claims nothing.
    await rawQuery(
      this.dataSource.manager,
      `WITH alert AS (
         UPDATE failure_alerts SET next_email_at = now() + interval '1 day' WHERE id = $1 AND next_email_at <= now()
         RETURNING id, emails + 1 AS number
       ), claimed AS (
         INSERT INTO failure_emails (alert_id, user_id, number)
         SELECT alert.id, p.user_id, alert.number FROM alert, unnest($2::uuid[]) AS p(user_id)
       )
       SELECT 1`,
      [alert.alertId, people.slice(0, room).map((person) => person.userId)],
    );
    return 'claimed';
  }

  // A first failure before a repeat, then whoever has had the fewest today, then whichever has waited longest.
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
        WHERE ${DUE} ORDER BY a.emails > 0, ${MAKERS_TODAY}, a.next_email_at, a.id ${limit}`,
    );
    return rows.map((row) => ({
      alertId: row.alert_id,
      id: row.id,
      userId: row.user_id,
      orgId: row.org_id,
    }));
  }

  // Who hears of it now: whoever it goes to, but nobody who turned it off or has had their day's emails, and of the owners those told longest ago.
  private async toEmail(workflow: WatchedWorkflow): Promise<FailureRecipient[]> {
    const people = await this.recipients.of(workflow);
    const ids = people.map((person) => person.userId);
    const off = await this.recipients.offFor(ids, workflow.id);
    const full = await rawQuery<{ user_id: string }>(
      this.dataSource.manager,
      `SELECT e.user_id FROM failure_emails e WHERE e.user_id = ANY($1::uuid[]) AND ${countsToday('e')}
        GROUP BY e.user_id HAVING count(*) >= ${FAILURE_EMAILS_PER_PERSON}`,
      [ids],
    );
    for (const { user_id: userId } of full) off.add(userId);
    const told = await this.lastTold(ids);
    return people
      .filter((person) => !off.has(person.userId))
      .sort((a, b) => (told.get(a.userId) ?? 0) - (told.get(b.userId) ?? 0))
      .slice(0, OWNERS_PER_EMAIL);
  }

  private async lastTold(userIds: string[]): Promise<Map<string, number>> {
    const rows = await rawQuery<{ user_id: string; at: Date }>(
      this.dataSource.manager,
      `SELECT user_id, max(COALESCE(tried_at, created_at)) AS at FROM failure_emails WHERE user_id = ANY($1::uuid[]) GROUP BY user_id`,
      [userIds],
    );
    return new Map(rows.map((row) => [row.user_id, row.at.getTime()]));
  }

  private get perDay(): number {
    return this.config.get('env', { infer: true }).failureEmailsPerDay;
  }

  private async sentInTheLastDay(): Promise<number> {
    const [row] = await rawQuery<{ sent: number }>(
      this.dataSource.manager,
      `SELECT count(*)::int AS sent FROM failure_emails e WHERE ${countsToday('e')}`,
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

  // Tries one, and answers the email still in doubt after it: `doubt`, or this one.
  private async tryOne(waiting: Waiting, doubt: Trouble | null): Promise<Trouble | null> {
    const { emailId: id } = waiting;
    const recipient = (await this.recipients.of(waiting)).find((p) => p.userId === waiting.recipientId);
    const off = await this.recipients.offFor([waiting.recipientId], waiting.id);
    if (!recipient || off.size > 0) {
      await (waiting.tries === 0 ? this.passOn(id) : this.close(id));
      return doubt;
    }
    const attempt = await this.begin(waiting);
    if (!attempt) return doubt;
    try {
      const content = await this.compose(waiting.id, recipient, attempt);
      await this.mailer.send(
        { purpose: 'workflow_failed', ref: id, to: recipient.to, idempotencyKey: `workflow_failed:${id}` },
        () => content,
      );
    } catch (err) {
      if (err instanceof MailError) return this.settle({ waiting, recipient, err }, doubt);
      await this.counted(id);
      this.logger.error(`Could not email workflow_failed ${id}: ${cleanProviderText(errorMessage(err))}`);
      return doubt;
    }
    await this.close(id);
    await this.counted(id);
    await forgetRefusedAddress(sqlOver(this.dataSource.manager), recipient.userId);
    return this.settle(null, doubt);
  }

  // What the provider answered this one, `null` once it took it, says what the one in doubt before it met: the provider's trouble or its own.
  private async settle(trouble: Trouble | null, doubt: Trouble | null): Promise<Trouble | null> {
    const concerns = trouble?.err.concerns ?? 'message';
    if (concerns === 'unclear' && !doubt) return trouble;
    const everybodys = concerns !== 'message';
    if (everybodys) this.providerPausedUntil = Date.now() + PROVIDER_PAUSE_MS;
    else this.answeredAt = Date.now();
    if (doubt) await this.record(doubt, everybodys);
    if (trouble) await this.record(trouble, everybodys);
    return null;
  }

  // One that may have gone out counts whosever trouble it was, as a server that answers too late would be sent it for ever.
  private async record({ waiting, recipient, err }: Trouble, everybodys: boolean): Promise<void> {
    if (everybodys && err.surelyUnsent) return this.giveBack(waiting.emailId);
    if (err instanceof MailRecipientRefused) return this.refused(waiting, recipient, err);
    await this.counted(waiting.emailId);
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

  // Its number is taken, and the next one waits its day or week from this try, which can be long after it was claimed.
  private async counted(emailId: string): Promise<void> {
    await rawMutate(
      this.dataSource.manager,
      `UPDATE failure_alerts a SET emails = e.number, next_email_at = ${nextEmailAfter('e.number')} FROM failure_emails e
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

  // It told nobody, so unless somebody else was told by the same number, whoever it goes to now is asked at once.
  private async passOn(emailId: string): Promise<void> {
    await rawMutate(
      this.dataSource.manager,
      `UPDATE failure_emails SET settled_at = now(), failures = NULL WHERE id = $1`,
      [emailId],
    );
    await rawMutate(
      this.dataSource.manager,
      `UPDATE failure_alerts a SET next_email_at = now() FROM failure_emails e
        WHERE e.id = $1 AND a.id = e.alert_id AND a.emails < e.number`,
      [emailId],
    );
  }

  // A try that surely sent nothing, to nobody, leaves the email as it was, so an outage uses up no try and tells nothing.
  private async giveBack(emailId: string): Promise<void> {
    await rawMutate(
      this.dataSource.manager,
      `UPDATE failure_emails SET tries = tries - 1, failures = CASE WHEN tries > 1 THEN failures END
        WHERE id = $1 AND settled_at IS NULL`,
      [emailId],
    );
  }

  private async refused(
    waiting: Waiting,
    { userId, to, as }: FailureRecipient,
    { refused }: MailRecipientRefused,
  ): Promise<void> {
    if (refused === 'recipient') {
      await noteRefusedAddress(sqlOver(this.dataSource.manager), userId, to);
      const standIns = as === 'maker' && (await this.recipients.of(waiting)).some((p) => p.as === 'owner');
      if (standIns) return this.passOn(waiting.emailId);
    }
    await this.close(waiting.emailId);
    await this.counted(waiting.emailId);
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
    // The API saves whatever a step's name was sent as.
    const step: unknown = failedAt && run?.workflow_ir ? nodeById(run.workflow_ir, failedAt)?.name : null;
    const goesSoon = hours > 0 && hours < WEEK_HOURS && run?.finished_at;
    return workflowFailedMail({
      workflowId,
      workflowName: attempt.workflow,
      environment: attempt.environment,
      failures: attempt.failures,
      firstFailedAt: attempt.first_failed_at,
      lastFailedAt: attempt.last_failed_at,
      step: typeof step === 'string' ? step : null,
      run: run
        ? { id: run.run_id, keptUntil: goesSoon ? new Date(goesSoon.getTime() + hours * HOUR_MS) : null }
        : null,
      standsInAt: as === 'owner' ? attempt.org : null,
      number: attempt.number,
      frontendUrl,
    });
  }
}

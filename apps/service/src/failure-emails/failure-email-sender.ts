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
import { type TriggerTroubleSaid, triggerTroubleMail } from '../mail/templates/trigger-trouble';
import { DAILY_FAILURE_EMAILS, workflowFailedMail } from '../mail/templates/workflow-failed';
import { failedNodeIdOf } from '../runs/run-failure';
import {
  FailureEmailRecipients,
  type FailureRecipient,
  type WatchedWorkflow,
} from './failure-email-recipients';
import { triggerInTrouble, TriggerTroubleWatch } from './trigger-trouble-watch';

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
/** How long an email waits, as long as no answer says whose trouble it is, before others are asked beside its person: nearly the day it may wait. */
const NEARLY_A_DAY = `interval '23 hours'`;
/** When it is tried for the last time: so shortly before it is given up that hardly a server put right by then is missed. */
const LAST_TRY = `interval '23 hours 55 minutes'`;

/** SQL for how long an email waits for its next try after an answer that doesn't say whose trouble it is: as long again as it has waited, six hours at most and never past {@link NEARLY_A_DAY}, and from then on half an hour, but never past {@link LAST_TRY}. */
const backOff = (e: string): string =>
  `GREATEST(interval '5 minutes', CASE WHEN ${e}.tried_at >= ${e}.created_at + ${NEARLY_A_DAY} THEN LEAST(interval '30 minutes', ${e}.created_at + ${LAST_TRY} - ${e}.tried_at)
     ELSE LEAST(${e}.tried_at - ${e}.created_at, interval '6 hours', ${e}.created_at + ${NEARLY_A_DAY} - ${e}.tried_at) END)`;

/** SQL true once an email may be tried: again after five minutes, longer than a send, so a try whose answer is still awaited is never made twice at once, or after its {@link backOff} where it is one of $3 and the provider has answered nothing since ($1); for the last time after an hour, or six where the provider has answered nothing since, so an outage doesn't use every try up. */
const mayTry = (e: string): string =>
  `(${e}.tried_at IS NULL OR ${e}.tried_at <= now() - CASE WHEN ${e}.id = ANY($3::uuid[]) AND ${e}.tried_at >= $1 THEN ${backOff(e)}
     WHEN ${e}.tries < 2 THEN interval '5 minutes' WHEN ${e}.tried_at < $1 THEN interval '1 hour' ELSE interval '6 hours' END)`;

const waits = (e: string): string =>
  `${e}.settled_at IS NULL AND ${e}.tries < ${FAILURE_EMAIL_TRIES} AND ${e}.user_id IS NOT NULL AND ${e}.created_at > now() - interval '24 hours'`;

/** SQL true for an email the day's limits count: tried within 24 hours, which can be long after it was claimed, or still to be sent. */
const countsToday = (e: string): string =>
  `((${e}.tries > 0 AND ${e}.tried_at > now() - interval '24 hours') OR (${waits(e)}))`;

/** SQL true for an email its person was refused within the day: it told nobody, so others are asked under the same number, and they aren't. */
const inVain = (e: string): string =>
  `(${e}.settled_at IS NOT NULL AND ${e}.tries = 0 AND ${e}.tried_at > now() - interval '24 hours')`;

/** SQL true for an alert whose runs failed more often than its emails said, but for those numbered `but`. */
const failedSince = (but: string): string =>
  `a.failures > COALESCE((SELECT max(said.failures) FROM failure_emails said WHERE said.alert_id = a.id AND said.number <> ${but}), 0)`;

const FAILED_TODAY = `a.last_failed_at > now() - interval '24 hours'`;

/** SQL true for an alert that is about failed runs, whatever its trigger does. */
const OF_RUNS = `COALESCE(${FAILED_TODAY} AND ${failedSince('0')}, false)`;

/** SQL true for an alert that is about its trigger alone, in a trouble from before the upgrade that first saw it. */
const OF_OLD_TROUBLE = `(${triggerInTrouble('a')} AND NOT ${OF_RUNS} AND (a.trigger_trouble ->> 'since_at_least')::boolean)`;

/** SQL true for an email that is about such a trouble, or will be. */
const ofOldTrouble = (e: string): string =>
  `(${e}.last_failed_at IS NULL AND (COALESCE(${e}.trigger_trouble,
     (SELECT oa.trigger_trouble FROM failure_alerts oa WHERE oa.id = ${e}.alert_id AND oa.trigger_ended_at IS NULL)) ->> 'since_at_least')::boolean)`;

/** How many of a day's emails may be about troubles from before an upgrade, which finds them all at once. */
const roomForOld = (perDay: number): number => Math.ceil(perDay / 2);

/** SQL true for an alert somebody could be emailed about now: its trigger is in trouble, or it failed within the day and more often than its last email said, that one is a day or a week old and none is on its way. */
const DUE = `a.next_email_at <= now() AND (${triggerInTrouble('a')} OR ${OF_RUNS})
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
  /** Which of its emails goes next. */
  number: number;
  /** Whether it is about a trouble of its trigger's from before an upgrade. */
  ofOldTrouble: boolean;
}

interface Waiting extends DueAlert {
  emailId: string;
  recipientId: string;
  tries: number;
  /** Whether one of its tries may have gone out, its answer lost. */
  mayHaveGone: boolean;
  /** Whether it was tried before, even where that try no longer counts. */
  tried: boolean;
  waitedADay: boolean;
  /** Whether the workflow's maker was asked at the same moment or still waits, so an owner may be told beside them. */
  besideMaker: boolean;
}

/** An email that didn't go out, and why. */
interface Trouble {
  waiting: Waiting;
  recipient: FailureRecipient;
  err: MailError;
}

/** What the emails of one call to {@link FailureEmailSender.send} say of each other. */
interface Pass {
  /** The one whose trouble may be everybody's, until the next is answered. */
  doubt: Trouble | null;
  /** The one asked again because another got through after it. */
  asksAgain: string | null;
  /** The ids of those tried in it. */
  tried: string[];
}

/** One try of one email, and what it says. */
interface Try {
  number: number;
  failures: number;
  /** When its runs failed; null when it is about the trigger alone. */
  first_failed_at: Date | null;
  last_failed_at: Date | null;
  last_run_id: string | null;
  trigger_trouble: TriggerTroubleSaid | null;
  has_other_trigger: boolean;
  workflow: string;
  environment: string;
  org: string | null;
  in_team: boolean;
}

interface LastRun {
  run_id: string;
  finished_at: Date | null;
  workflow_ir: WorkflowIR | null;
  steps: Array<Record<string, unknown>> | null;
}

/** Sends the emails that say a workflow failed or its trigger stopped working, one at a time and with no lock held: each is claimed as a row first, so a stop between the two sends it again rather than never. */
@Injectable()
export class FailureEmailSender {
  private readonly logger = new Logger('FailureEmails');
  private toldHeldBackAt = 0;
  private providerPausedUntil = 0;
  /** When the provider last took a message or said why not this one. */
  private answeredAt = 0;
  /** The ids of the emails whose last answer didn't say whose trouble it is; a restart, which may have put it right, forgets them. */
  private readonly unclear = new Set<string>();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly recipients: FailureEmailRecipients,
    private readonly triggers: TriggerTroubleWatch,
    private readonly mailer: Mailer,
  ) {}

  /** Sends what is owed until nothing is, `signal` aborts, `maxMs` passes or the provider sends nothing; what it leaves goes with a later call. No email waits for another's next try. */
  async send(signal: AbortSignal, maxMs: number): Promise<void> {
    const until = Date.now() + maxMs;
    await this.dropOld();
    const pass: Pass = { doubt: null, asksAgain: null, tried: [] };
    while (!signal.aborted && !this.providerPaused && Date.now() < until) {
      const next = await this.nextWaiting(pass);
      if (!next || next.tried) {
        const claim = await this.claim();
        if (claim === 'claimed' || claim === 'nobody') continue;
        if (claim === 'day_full') await this.tellHeldBack();
        if (!next) break;
      }
      await this.tryOne(next, pass);
    }
    if (pass.doubt) await this.record(pass.doubt, true);
  }

  private get providerPaused(): boolean {
    return this.mailer.pause !== null || Date.now() < this.providerPausedUntil;
  }

  // One that never went out counts for nothing; one that did counts toward the day's limits even once its workflow is gone.
  private async dropOld(): Promise<void> {
    const dropped = await rawMutateReturning<{ id: string }>(
      this.dataSource.manager,
      `DELETE FROM failure_emails WHERE id IN (
         SELECT e.id FROM failure_emails e
          WHERE NOT ${countsToday('e')} AND NOT ${inVain('e')}
            AND (e.tries = 0 OR NOT EXISTS (SELECT 1 FROM failure_alerts a WHERE a.id = e.alert_id))
            FOR UPDATE SKIP LOCKED) RETURNING id`,
    );
    for (const { id } of dropped) this.unclear.delete(id);
  }

  /** Deletes every count and every record of an email, for an instance that sends none any more; each person's switches stay. */
  async forgetAll(): Promise<void> {
    await this.dataSource.query(`DELETE FROM failure_emails`);
    await this.dataSource.query(`DELETE FROM failure_alerts`);
  }

  // The one to send next: never tried before tried, then whichever was tried or claimed longest ago; those asked beside a maker who still waits come after them, and only once the maker may be asked again.
  private async nextWaiting({ tried }: Pass): Promise<Waiting | null> {
    const [row] = await rawQuery<{
      id: string;
      recipient_id: string;
      tries: number;
      may_have_gone: boolean;
      tried: boolean;
      waited_a_day: boolean;
      beside_maker: boolean;
      alert_id: string;
      number: number;
      of_old_trouble: boolean;
      workflow_id: string;
      user_id: string | null;
      org_id: string | null;
    }>(
      this.dataSource.manager,
      `SELECT e.id, e.user_id AS recipient_id, e.tries, e.failures IS NOT NULL AS may_have_gone, e.tried_at IS NOT NULL AS tried,
              e.created_at <= now() - ${NEARLY_A_DAY} AS waited_a_day,
              EXISTS (SELECT 1 FROM failure_emails m WHERE m.alert_id = e.alert_id AND m.number = e.number
                        AND m.user_id = w.user_id
                        AND (m.settled_at IS NULL OR m.tries = 0 OR m.created_at = e.created_at)) AS beside_maker,
              e.alert_id, e.number, ${OF_OLD_TROUBLE} AS of_old_trouble, w.id AS workflow_id, w.user_id, w.org_id
         FROM failure_emails e JOIN failure_alerts a ON a.id = e.alert_id JOIN workflows w ON w.id = a.workflow_id
        WHERE ${waits('e')} AND ${mayTry('e')}
          AND NOT EXISTS (SELECT 1 FROM failure_emails m WHERE m.alert_id = e.alert_id AND m.number = e.number AND m.user_id = w.user_id
                             AND ${waits('m')} AND NOT ${mayTry('m')} AND m.id <> ALL($2::uuid[]))
        ORDER BY COALESCE((SELECT m.tried_at FROM failure_emails m
                            WHERE m.alert_id = e.alert_id AND m.number = e.number AND m.user_id = w.user_id AND ${waits('m')}
                            ORDER BY m.created_at LIMIT 1), e.tried_at) NULLS FIRST,
                 e.created_at, e.user_id IS DISTINCT FROM w.user_id, e.id LIMIT 1`,
      [new Date(this.answeredAt), tried, [...this.unclear]],
    );
    if (!row) return null;
    return {
      emailId: row.id,
      recipientId: row.recipient_id,
      tries: row.tries,
      mayHaveGone: row.may_have_gone,
      tried: row.tried,
      waitedADay: row.waited_a_day,
      besideMaker: row.beside_maker,
      alertId: row.alert_id,
      number: row.number,
      ofOldTrouble: row.of_old_trouble,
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
    const room = await this.roomFor(alert);
    // Whatever else is due then is such a trouble too.
    if (room <= 0) return alert.ofOldTrouble && (await this.roomFor()) > 0 ? 'none_due' : 'day_full';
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

  // Failed runs before triggers in trouble, and those from before an upgrade last; of each a first email before a repeat, then whoever has had the fewest today, then whichever has waited longest.
  private async due(limit = ''): Promise<DueAlert[]> {
    const rows = await rawQuery<{
      alert_id: string;
      number: number;
      of_old_trouble: boolean;
      id: string;
      user_id: string | null;
      org_id: string | null;
    }>(
      this.dataSource.manager,
      `SELECT a.id AS alert_id, a.emails + 1 AS number, ${OF_OLD_TROUBLE} AS of_old_trouble, w.id, w.user_id, w.org_id
         FROM failure_alerts a JOIN workflows w ON w.id = a.workflow_id
        WHERE ${DUE} ORDER BY NOT ${OF_RUNS}, ${OF_OLD_TROUBLE}, a.emails > 0, ${MAKERS_TODAY}, a.next_email_at, a.id ${limit}`,
    );
    return rows.map((row) => ({
      alertId: row.alert_id,
      number: row.number,
      ofOldTrouble: row.of_old_trouble,
      id: row.id,
      userId: row.user_id,
      orgId: row.org_id,
    }));
  }

  // Who hears of it now: whoever it goes to but `besides`, but nobody who was refused it, turned it off or has had their day's emails, and of the owners those told longest ago.
  private async toEmail(alert: DueAlert, besides: string[] = []): Promise<FailureRecipient[]> {
    const people = await this.recipients.of(alert, [...besides, ...(await this.askedInVain(alert))]);
    const ids = people.map((person) => person.userId);
    const off = await this.recipients.offFor(ids, alert.id);
    const full = await rawQuery<{ user_id: string }>(
      this.dataSource.manager,
      `SELECT e.user_id FROM failure_emails e WHERE e.user_id = ANY($1::uuid[]) AND ${countsToday('e')}
        GROUP BY e.user_id HAVING count(*) >= ${FAILURE_EMAILS_PER_PERSON}
            OR ($2 AND count(*) FILTER (WHERE ${ofOldTrouble('e')}) >= ${roomForOld(FAILURE_EMAILS_PER_PERSON)})`,
      [ids, alert.ofOldTrouble],
    );
    for (const { user_id: userId } of full) off.add(userId);
    const told = await this.lastTold(ids);
    const wanted = people.filter((person) => !off.has(person.userId));
    const owners = wanted
      .filter((person) => person.as === 'owner')
      .sort((a, b) => (told.get(a.userId) ?? 0) - (told.get(b.userId) ?? 0));
    return [...wanted.filter((person) => person.as === 'maker'), ...owners.slice(0, OWNERS_PER_EMAIL)];
  }

  private async askedInVain({ alertId, number }: DueAlert): Promise<string[]> {
    const rows = await rawQuery<{ user_id: string }>(
      this.dataSource.manager,
      `SELECT e.user_id FROM failure_emails e WHERE e.alert_id = $1 AND e.number = $2 AND ${inVain('e')}`,
      [alertId, number],
    );
    return rows.map((row) => row.user_id);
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

  // How many of the day's emails are left, for `alert` or for whatever comes.
  private async roomFor(alert?: DueAlert): Promise<number> {
    const [sent] = await rawQuery<{ all: number; old: number }>(
      this.dataSource.manager,
      `SELECT count(*)::int AS all, (count(*) FILTER (WHERE ${ofOldTrouble('e')}))::int AS old
         FROM failure_emails e WHERE ${countsToday('e')}`,
    );
    const left = this.perDay - (sent?.all ?? 0);
    const ofOld = roomForOld(this.perDay) - (sent?.old ?? 0);
    return Math.max(alert?.ofOldTrouble ? Math.min(left, ofOld) : left, 0);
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

  private async tryOne(waiting: Waiting, pass: Pass): Promise<void> {
    const { emailId: id } = waiting;
    const recipient = await this.stillFor(waiting);
    if (!recipient || !(await this.stillTrue(waiting)))
      return waiting.mayHaveGone ? this.close(id) : this.toldNobody(waiting, false);
    const attempt = await this.begin(waiting);
    if (!attempt) return;
    pass.tried.push(id);
    this.unclear.delete(id);
    try {
      const content = await this.compose(waiting.id, recipient, attempt);
      await this.mailer.send(
        { purpose: 'workflow_failed', ref: id, to: recipient.to, idempotencyKey: `workflow_failed:${id}` },
        () => content,
      );
    } catch (err) {
      if (err instanceof MailError) return this.settle({ waiting, recipient, err }, pass);
      await this.counted(id);
      this.logger.error(`Could not email workflow_failed ${id}: ${cleanProviderText(errorMessage(err))}`);
      return;
    }
    await this.close(id);
    await this.counted(id);
    await forgetRefusedAddress(sqlOver(this.dataSource.manager), recipient.userId);
    await this.settle(null, pass);
  }

  // Its reader, unless by now it goes to somebody else or they turned it off.
  private async stillFor(waiting: Waiting): Promise<FailureRecipient | null> {
    const { recipientId, userId, besideMaker } = waiting;
    const inVain = await this.askedInVain(waiting);
    const people = await this.recipients.of(waiting, inVain);
    if (besideMaker && userId) people.push(...(await this.recipients.of(waiting, [...inVain, userId])));
    const off = await this.recipients.offFor([recipientId], waiting.id);
    return (off.size === 0 && people.find((person) => person.userId === recipientId)) || null;
  }

  // Whose trouble one met: its own, everybody's, or in doubt until the next is answered; `null` once it got through, which says the one in doubt was refused for itself.
  private async settle(trouble: Trouble | null, pass: Pass): Promise<void> {
    const { doubt } = pass;
    if (!trouble) {
      this.answeredAt = Date.now();
      pass.doubt = null;
      if (doubt) await this.settleItsOwn(doubt, pass);
      return;
    }
    const { waiting, err } = trouble;
    const itsOwn =
      err.concerns === 'message' || (err.concerns === 'unclear' && pass.asksAgain === waiting.emailId);
    if (itsOwn) {
      this.answeredAt = Date.now();
      return this.record(trouble, false);
    }
    // The owners' answers come next, so they say more of it than one in doubt before it would.
    const inDoubt = err.concerns === 'unclear' && ((await this.askOwnersToo(trouble)) || !doubt);
    pass.doubt = inDoubt ? trouble : null;
    if (doubt) await this.record(doubt, true);
    if (inDoubt) return;
    this.providerPausedUntil = Date.now() + PROVIDER_PAUSE_MS;
    await this.record(trouble, true);
  }

  // The provider's trouble may have ended between the two, and a refusal lasts, so one refused is asked once more.
  private async settleItsOwn(doubt: Trouble, pass: Pass): Promise<void> {
    if (!(doubt.err instanceof MailRecipientRefused)) return this.record(doubt, false);
    await this.giveBack(doubt.waiting);
    pass.asksAgain = doubt.waiting.emailId;
    await this.tryOne(doubt.waiting, pass);
  }

  // One that may have gone out counts whosever trouble it was, as a server that answers too late would be sent it for ever.
  private async record({ waiting, recipient, err }: Trouble, everybodys: boolean): Promise<void> {
    if (!err.surelyUnsent) return this.counted(waiting.emailId);
    if (everybodys) {
      if (err.concerns === 'unclear') this.unclear.add(waiting.emailId);
      return this.giveBack(waiting);
    }
    const refused = err instanceof MailRecipientRefused;
    if (!refused && waiting.tries + 1 < FAILURE_EMAIL_TRIES) return this.giveBack(waiting, 0);
    await (waiting.mayHaveGone ? this.close(waiting.emailId) : this.toldNobody(waiting, true));
    if (refused && err.refused === 'recipient')
      await noteRefusedAddress(sqlOver(this.dataSource.manager), recipient.userId, recipient.to);
  }

  // A day of answers that never said whose trouble it is: the owners are asked beside the maker, once, and nothing is noted of the address.
  private async askOwnersToo({ waiting, recipient, err }: Trouble): Promise<boolean> {
    if (!waiting.waitedADay || !err.surelyUnsent || recipient.as !== 'maker') return false;
    const owners = await this.toEmail(waiting, [recipient.userId]);
    const room = await this.roomFor(waiting);
    const asked = await rawMutate(
      this.dataSource.manager,
      `INSERT INTO failure_emails (alert_id, user_id, number)
       SELECT $1, p.user_id, $2 FROM unnest($3::uuid[]) AS p(user_id)
        WHERE NOT EXISTS (SELECT 1 FROM failure_emails e WHERE e.alert_id = $1 AND e.number = $2 AND e.user_id <> $4
                             AND (e.tries > 0 OR ${waits('e')}))`,
      [waiting.alertId, waiting.number, owners.slice(0, room).map((owner) => owner.userId), recipient.userId],
    );
    return asked > 0;
  }

  // Whether what it says, or would, is so right now, as its trigger may work again since the last look.
  private async stillTrue({ emailId, id: workflowId }: Waiting): Promise<boolean> {
    await this.triggers.lookAt(workflowId);
    const rows = await rawQuery(
      this.dataSource.manager,
      `SELECT 1 FROM failure_emails e JOIN failure_alerts a ON a.id = e.alert_id
        WHERE e.id = $1 AND (${triggerInTrouble('a')} OR CASE WHEN e.failures IS NULL THEN ${failedSince('e.number')} ELSE e.trigger_trouble IS NULL END)`,
      [emailId],
    );
    return rows.length > 0;
  }

  // Counts the try before it is made. One that may have gone out is only ever repeated as it was; any other says what is true by now.
  private async begin({ emailId, tries }: Waiting): Promise<Try | null> {
    const kept = (column: string, first = `a.${column}`): string =>
      `${column} = CASE WHEN e.failures IS NULL THEN ${first} ELSE e.${column} END`;
    const trouble = `CASE WHEN ${triggerInTrouble('a')} THEN a.trigger_trouble END`;
    // One about the trigger speaks of the runs only where they failed since the last email.
    const ofRuns = (column: string): string =>
      kept(
        column,
        `CASE WHEN NOT ${triggerInTrouble('a')} OR (${FAILED_TODAY} AND ${failedSince('e.number')}) THEN a.${column} END`,
      );
    const [attempt] = await rawMutateReturning<Try>(
      this.dataSource.manager,
      `UPDATE failure_emails e
          SET tries = e.tries + 1, tried_at = now(), ${kept('failures')}, ${kept('trigger_trouble', trouble)},
              ${ofRuns('first_failed_at')}, ${ofRuns('last_failed_at')}, ${ofRuns('last_run_id')}
         FROM failure_alerts a
         JOIN workflows w ON w.id = a.workflow_id
         JOIN environments env ON env.id = a.environment_id
         LEFT JOIN organizations o ON o.id = w.org_id
        WHERE a.id = e.alert_id AND e.id = $1 AND e.tries = $2 AND e.settled_at IS NULL
          AND (e.failures IS NOT NULL OR a.failures > 0 OR ${triggerInTrouble('a')})
        RETURNING e.number, e.failures, e.first_failed_at, e.last_failed_at, e.last_run_id, e.trigger_trouble,
                  w.name AS workflow, env.name AS environment, o.name AS org, NOT COALESCE(o.is_personal, true) AS in_team,
                  (SELECT count(*) > 1 FROM runtime_trigger_activations t
                    WHERE t.workflow_id = w.id AND t.environment_id = env.id) AS has_other_trigger`,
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

  // A try that surely sent nothing leaves what the email says open, and one the provider's trouble met isn't counted either.
  private async giveBack({ emailId, mayHaveGone }: Waiting, tries = 1): Promise<void> {
    await rawMutate(
      this.dataSource.manager,
      `UPDATE failure_emails SET tries = tries - $2, failures = CASE WHEN $3 THEN failures END
        WHERE id = $1 AND settled_at IS NULL`,
      [emailId, tries, mayHaveGone],
    );
  }

  // Nothing of it went out, so it takes none of the day's room, and unless its number told somebody else, whoever it goes to now is asked at once: not its reader, if they were `asked`. In this order: a stop before the last leaves an email that waits and surely didn't go out.
  private async toldNobody(waiting: Waiting, asked: boolean): Promise<void> {
    const { emailId, alertId, number } = waiting;
    await this.giveBack(waiting, asked ? 1 : 0);
    await rawMutate(
      this.dataSource.manager,
      `UPDATE failure_alerts SET next_email_at = now() WHERE id = $1 AND emails < $2`,
      [alertId, number],
    );
    await rawMutate(
      this.dataSource.manager,
      `UPDATE failure_emails SET settled_at = now(), tries = 0, failures = NULL, tried_at = CASE WHEN $2 THEN tried_at END
        WHERE id = $1`,
      [emailId, asked],
    );
  }

  private async compose(workflowId: string, { as }: FailureRecipient, attempt: Try): Promise<MailContent> {
    const { frontendUrl, runHistoryMaxAgeHours: hours } = this.config.get('env', { infer: true });
    const { trigger_trouble: trouble, first_failed_at: first, last_failed_at: last } = attempt;
    const about = {
      workflowId,
      workflowName: attempt.workflow,
      environment: attempt.environment,
      standsInAt: as === 'owner' ? attempt.org : null,
      number: attempt.number,
      frontendUrl,
    };
    if (trouble)
      return triggerTroubleMail({
        ...about,
        trouble,
        failed: last && { times: attempt.failures, last },
        hasOtherTrigger: attempt.has_other_trigger,
        inTeam: attempt.in_team,
      });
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
      ...about,
      failures: attempt.failures,
      firstFailedAt: first!,
      lastFailedAt: last!,
      step: typeof step === 'string' ? step : null,
      run: run
        ? { id: run.run_id, keptUntil: goesSoon ? new Date(goesSoon.getTime() + hours * HOUR_MS) : null }
        : null,
    });
  }
}

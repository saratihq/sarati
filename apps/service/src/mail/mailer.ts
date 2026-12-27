import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import { errorMessage } from '../common/error-message';
import { MailError, MailLimitReached, MailRecipientRefused } from './mail-errors';
import { type MailPause, MailPaused } from './mail-pause';
import { parseRecipient } from './recipient';
import type { MailContent } from './templates/letter';

/** What a message is for, which every log line about it names beside its row id. */
export type MailPurpose =
  | 'invite'
  | 'test'
  | 'sign_up_code'
  | 'account_exists'
  | 'password_reset_code'
  | 'reset_use_provider'
  | 'password_changed'
  | 'sign_in_paused'
  | 'method_connected'
  | 'method_disconnected'
  | 'email_change_code'
  | 'email_changed'
  | 'two_step_enabled'
  | 'two_step_disabled'
  | 'backup_codes_regenerated'
  | 'two_step_paused'
  | 'confirm_paused'
  | 'workflow_failed'
  | 'backup';

/** Who a message goes to, what it is for and which row it is about. */
export interface MailEnvelope {
  purpose: MailPurpose;
  /** The id of the row the message is about: the only way a log line names it. */
  ref: string;
  to: string;
  /** Sent as Resend's Idempotency-Key, so the same message asked for twice goes out once. */
  idempotencyKey: string;
}

/** One message to one recipient, as a transport sends it. */
export type MailMessage = MailEnvelope & MailContent;

/** One way out: an SMTP server, or Resend's API. */
export interface MailTransport {
  /** Where mail goes and how it is secured, for the boot log; never a credential. */
  readonly description: string;
  /** Send to `message.to`, already checked; resolves with how the provider knows the message — Resend's id, or the SMTP server's acceptance reply and the Message-ID — or throws a {@link MailError}. */
  deliver(message: MailMessage): Promise<string>;
  /** Connect and sign in without sending; throws a {@link MailError}. */
  verify?(): Promise<void>;
}

/** A send's outcome: how the provider knows the message once it accepted it, or nothing sent because no transport is configured. */
export type MailReceipt = { sent: true; trace: string } | { sent: false };

/** This instance's mail, through its one transport or none, paused while its provider's limit is spent or every message fails there; a log line names a message by purpose and row id, never its recipient. */
export class Mailer implements OnApplicationBootstrap {
  private readonly logger = new Logger('Mail');
  private paused: MailPause | null = null;

  constructor(private readonly transport: MailTransport | null) {}

  /** Whether a transport is configured, so mail is sent at all. */
  get delivers(): boolean {
    return this.transport !== null;
  }

  /** Why and until when this instance sends no mail, or null while it sends. */
  get pause(): MailPause | null {
    const paused = this.paused;
    return paused && paused.until.getTime() > Date.now() ? paused : null;
  }

  /** Send nothing until `pause.until`, unless a pause already holds longer. */
  pauseFor(pause: MailPause): void {
    const holding = this.pause;
    if (!holding || holding.until < pause.until) this.paused = pause;
  }

  onApplicationBootstrap(): void {
    const transport = this.transport;
    if (!transport) {
      this.logger.log(
        "No email transport is configured, so invites are not emailed — their link is in the organization's settings — and a sign-up is not asked to confirm its address. Set SMTP_HOST or RESEND_API_KEY with EMAIL_FROM to send them.",
      );
      return;
    }
    if (!transport.verify) {
      this.logger.log(`Sending mail ${transport.description}`);
      return;
    }
    void transport.verify().then(
      () => this.logger.log(`Sending mail ${transport.description}`),
      (err: unknown) =>
        this.logger.warn(
          `Mail ${transport.description} does not work yet, so every send fails until it does: ${errorMessage(err)}`,
        ),
    );
  }

  /** Send what `compose` writes, composed only when there is a transport to send it and mail is not paused; a failure is logged by purpose and row id and thrown as a {@link MailError}, and a spent sending limit pauses mail until it resets. */
  async send(envelope: MailEnvelope, compose: () => MailContent): Promise<MailReceipt> {
    if (!this.transport) {
      this.logger.log(
        `No email transport is configured, so ${envelope.purpose} ${envelope.ref} was not emailed`,
      );
      return { sent: false };
    }
    try {
      const paused = this.pause;
      if (paused) throw new MailPaused(paused);
      const to = parseRecipient(envelope.to);
      if (!to) throw new MailRecipientRefused('the address is not one mail can be sent to', 'recipient');
      const trace = await this.transport.deliver({ ...envelope, ...compose(), to });
      this.logger.log(`Emailed ${envelope.purpose} ${envelope.ref}: ${trace}`);
      return { sent: true, trace };
    } catch (err) {
      if (err instanceof MailLimitReached) {
        this.pauseFor({ reason: err.period === 'daily' ? 'daily_limit' : 'monthly_limit', until: err.until });
      }
      if (err instanceof MailError) {
        this.logger.warn(`Could not email ${envelope.purpose} ${envelope.ref}: ${err.name}: ${err.message}`);
      }
      throw err;
    }
  }
}

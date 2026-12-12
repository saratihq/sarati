import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import { errorMessage } from '../common/error-message';
import { MailError, MailRecipientRefused } from './mail-errors';
import { parseRecipient } from './recipient';

/** What a message is for, which every log line about it names beside its row id. */
export type MailPurpose = 'invite' | 'test';

/** One message to one recipient. */
export interface MailMessage {
  purpose: MailPurpose;
  /** The id of the row the message is about: the only way a log line names it. */
  ref: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Sent as Resend's Idempotency-Key, so the same message asked for twice goes out once. */
  idempotencyKey: string;
}

/** One way out: an SMTP server, or Resend's API. */
export interface MailTransport {
  /** Where mail goes and how it is secured, for the boot log; never a credential. */
  readonly description: string;
  /** Send to `message.to`, already checked; resolves with the provider's id for the message, or throws a {@link MailError}. */
  deliver(message: MailMessage): Promise<string>;
  /** Connect and sign in without sending; throws a {@link MailError}. */
  verify?(): Promise<void>;
}

/** A send's outcome: the provider's id once it accepted the message, or nothing sent because no transport is configured. */
export type MailReceipt = { sent: true; id: string } | { sent: false };

/** This instance's mail, through its one transport or none; a log line names a message by purpose and row id, never its recipient. */
export class Mailer implements OnApplicationBootstrap {
  private readonly logger = new Logger('Mail');

  constructor(private readonly transport: MailTransport | null) {}

  /** Whether a transport is configured, so mail is sent at all. */
  get delivers(): boolean {
    return this.transport !== null;
  }

  onApplicationBootstrap(): void {
    const transport = this.transport;
    if (!transport) {
      this.logger.log(
        "No email transport is configured, so invites are not emailed — their link is in the organization's settings. Set SMTP_HOST or RESEND_API_KEY with EMAIL_FROM to send them.",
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

  /** Send `message`; a failure is logged by purpose and row id and thrown as a {@link MailError}. */
  async send(message: MailMessage): Promise<MailReceipt> {
    if (!this.transport) {
      this.logger.log(
        `No email transport is configured, so ${message.purpose} ${message.ref} was not emailed`,
      );
      return { sent: false };
    }
    try {
      const to = parseRecipient(message.to);
      if (!to) throw new MailRecipientRefused('the address is not one mail can be sent to');
      const id = await this.transport.deliver({ ...message, to });
      this.logger.log(`Emailed ${message.purpose} ${message.ref}`);
      return { sent: true, id };
    } catch (err) {
      if (err instanceof MailError) {
        this.logger.warn(`Could not email ${message.purpose} ${message.ref}: ${err.name}: ${err.message}`);
      }
      throw err;
    }
  }
}

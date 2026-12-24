import { redactSecrets } from '@sarati/actions-sdk';

import { DomainError } from '../common/domain-error';
import { cutText } from '../common/whole-json';

const ADDRESS = /[^\s<>()[\]",;:]+@[^\s<>()[\]"',;:]+/g;
const MAX_PROVIDER_TEXT = 200;

/** Provider text fit for a log or an answer: every address and secret taken out, at most 200 characters. */
export function cleanProviderText(text: string): string {
  return cutText(redactSecrets(text.replace(ADDRESS, '[address]')), MAX_PROVIDER_TEXT);
}

/** Whom a provider's answer is about: this one `message`, `everybody`'s, or `unclear` until another message has been tried. */
export type MailTrouble = 'message' | 'everybody' | 'unclear';

/** A message that was not sent; its text names status codes and cleaned provider text, never the recipient. */
export abstract class MailError extends DomainError {
  /** Whether this try certainly sent nothing; false where the provider may have taken the message and only its answer was lost. */
  readonly surelyUnsent: boolean = true;
  readonly concerns: MailTrouble = 'everybody';
}

/** The provider could not be reached, refused this instance's credentials or sender, failed on its side, or broke off: every message fails alike. */
export class MailUnavailable extends MailError {
  constructor(
    reason: string,
    override readonly surelyUnsent = false,
    override readonly concerns: MailTrouble = 'everybody',
  ) {
    super(`Email could not be sent: ${reason}`, 503, { code: 'mail_unavailable' });
    this.name = 'MailUnavailable';
  }
}

/** The provider refused this one message or its recipient, so trying it again can't help and every other message still goes. */
export class MailRecipientRefused extends MailError {
  constructor(
    reason: string,
    /** What was refused, as far as the provider says; only a refused `recipient` says anything about the address. */
    readonly refused: 'recipient' | 'message' = 'message',
    override readonly concerns: MailTrouble = 'message',
  ) {
    super(`Email could not be sent: ${reason}`, 422, { code: 'mail_recipient_refused' });
    this.name = 'MailRecipientRefused';
  }
}

/** The provider refused because this instance's daily or monthly sending limit is spent, so nothing is sent until `until`. */
export class MailLimitReached extends MailError {
  constructor(
    reason: string,
    readonly period: 'daily' | 'monthly',
    readonly until: Date,
  ) {
    super(`Email could not be sent: ${reason}`, 503, { code: 'mail_limit_reached' });
    this.name = 'MailLimitReached';
  }
}

/** The provider asked to be tried again later: for this one message, as a full mailbox does, or for every one, as a sending rate does. */
export class MailThrottled extends MailError {
  constructor(
    reason: string,
    override readonly concerns: MailTrouble,
  ) {
    super(`Email could not be sent yet: ${reason}`, 429, { code: 'mail_throttled' });
    this.name = 'MailThrottled';
  }
}

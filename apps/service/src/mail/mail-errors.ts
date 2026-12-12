import { redactSecrets } from '@sarati/actions-sdk';

import { DomainError } from '../common/domain-error';

const ADDRESS = /[^\s<>()[\]"',;:]+@[^\s<>()[\]"',;:]+/g;
const MAX_PROVIDER_TEXT = 200;

/** Provider text fit for a log or an answer: every address and secret taken out, at most 200 characters. */
export function cleanProviderText(text: string): string {
  return redactSecrets(text.replace(ADDRESS, '[address]')).slice(0, MAX_PROVIDER_TEXT);
}

/** A message that was not sent; its text names status codes and cleaned provider text, never the recipient. */
export abstract class MailError extends DomainError {}

/** The provider could not be reached, refused this instance's credentials or sender, or broke off. */
export class MailUnavailable extends MailError {
  constructor(reason: string) {
    super(`Email could not be sent: ${reason}`, 503, { code: 'mail_unavailable' });
    this.name = 'MailUnavailable';
  }
}

/** The provider refused the recipient, or the address is not one mail can be sent to. */
export class MailRecipientRefused extends MailError {
  constructor(reason: string) {
    super(`Email could not be sent: ${reason}`, 422, { code: 'mail_recipient_refused' });
    this.name = 'MailRecipientRefused';
  }
}

/** The provider asked to be tried again later. */
export class MailThrottled extends MailError {
  constructor(reason: string, retryAfterSeconds: number | null) {
    super(`Email could not be sent yet: ${reason}`, 429, {
      code: 'mail_throttled',
      ...(retryAfterSeconds === null ? {} : { retry_after_s: retryAfterSeconds }),
    });
    this.name = 'MailThrottled';
  }
}

import { MailError } from './mail-errors';

/** A stretch in which this instance sends no mail (constitution row 31): its provider's daily or monthly sending limit is spent, or every message fails at the provider. */
export interface MailPause {
  reason: 'daily_limit' | 'monthly_limit' | 'unavailable';
  until: Date;
}

/** How long this instance sends nothing once a message the provider failed as a whole is given up after its last try. */
export const UNAVAILABLE_PAUSE_MS = 60_000;

/** How an answer names a pause: the code its refusal carries, and the seconds until it ends. */
export interface PauseDetails {
  code: 'mail_daily_limit_reached' | 'mail_monthly_limit_reached' | 'mail_unavailable';
  retry_after_s: number;
}

/** `pause` as an answer names it, from `now`. */
export function pauseDetails(pause: MailPause, now = Date.now()): PauseDetails {
  const retry_after_s = Math.max(1, Math.ceil((pause.until.getTime() - now) / 1000));
  switch (pause.reason) {
    case 'daily_limit':
      return { code: 'mail_daily_limit_reached', retry_after_s };
    case 'monthly_limit':
      return { code: 'mail_monthly_limit_reached', retry_after_s };
    case 'unavailable':
      return { code: 'mail_unavailable', retry_after_s };
  }
}

// Resend names no reset for a monthly limit, so its refusal promises no time.
function pausedText({ reason, until }: MailPause): string {
  if (reason === 'monthly_limit') {
    return "This instance sends no email for now: its email provider's monthly sending limit is reached.";
  }
  const why =
    reason === 'daily_limit'
      ? "its email provider's daily sending limit is reached"
      : "its email provider can't be reached or is refusing its email";
  return `This instance sends no email until ${until.toISOString()}: ${why}.`;
}

/** Nothing was sent, and no code begun, because this instance's mail is paused; the same answer for every address. */
export class MailPaused extends MailError {
  constructor(readonly pause: MailPause) {
    super(pausedText(pause), 503, { ...pauseDetails(pause) });
    this.name = 'MailPaused';
  }
}

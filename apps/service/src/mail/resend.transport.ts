import { BoundedRequestError, boundedRequest } from '../common/bounded-request';
import { isRecord } from '../common/json-util';
import type { MailTransportConfig } from '../config/env.config';
import {
  cleanProviderText,
  type MailError,
  MailLimitReached,
  MailRecipientRefused,
  MailThrottled,
  MailUnavailable,
} from './mail-errors';
import type { MailMessage, MailTransport } from './mailer';

/** A Resend transport's settings, as the environment configures them. */
export type ResendConfig = Extract<MailTransportConfig, { kind: 'resend' }>;

const ERROR_NAME = /^[a-z_]{1,64}$/;
const QUOTA_PERIODS: ReadonlyMap<string, 'daily' | 'monthly'> = new Map([
  ['daily_quota_exceeded', 'daily'],
  ['monthly_quota_exceeded', 'monthly'],
]);
// Resend's documented answers about one request: a field it failed, its idempotency key reused.
const MESSAGE_REFUSALS: ReadonlySet<number> = new Set([400, 409, 422]);
// Its answers about the key, the account or the address of its API, which every message gets.
const ACCOUNT_REFUSALS: ReadonlySet<number> = new Set([401, 403, 404, 405]);

// Resend's error `message` can quote the recipient, so only its machine-readable `name` is kept.
function errorNameOf(json: unknown): string | null {
  const name = isRecord(json) ? json.name : undefined;
  return typeof name === 'string' && ERROR_NAME.test(name) ? name : null;
}

// Resend's daily quota resets at midnight UTC; it names no reset for the monthly one, so that is asked again then too.
function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

/** Mail through Resend's HTTPS API, for hosts that block outbound SMTP: no redirect followed, each request bounded in time and size. */
export class ResendTransport implements MailTransport {
  readonly description: string;

  constructor(private readonly config: ResendConfig) {
    this.description = `from ${config.from.address.split('@')[1]} through Resend (${new URL(config.apiUrl).origin})`;
  }

  async deliver(message: MailMessage): Promise<string> {
    const { from } = this.config;
    let answer: Awaited<ReturnType<typeof boundedRequest>>;
    try {
      answer = await boundedRequest(`${this.config.apiUrl}/emails`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.apiKey}`,
          'content-type': 'application/json',
          'idempotency-key': message.idempotencyKey,
          'user-agent': 'Sarati',
        },
        body: JSON.stringify({
          from: `"${from.name}" <${from.address}>`,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
      });
    } catch (err) {
      if (err instanceof BoundedRequestError) {
        throw new MailUnavailable(
          cleanProviderText(err.message),
          err.neverSent,
          err.neverSent ? 'everybody' : 'unclear',
        );
      }
      throw err;
    }
    const id = isRecord(answer.json) ? answer.json.id : undefined;
    if (answer.status >= 200 && answer.status < 300 && typeof id === 'string') return `Resend id ${id}`;
    throw failureOf(answer.status, errorNameOf(answer.json));
  }
}

function failureOf(status: number, name: string | null): MailError {
  const answered = `Resend answered ${status}${name ? ` ${name}` : ''}`;
  const period = name === null ? undefined : QUOTA_PERIODS.get(name);
  if (status === 429 && period) {
    const until = nextUtcMidnight(new Date());
    const wait =
      period === 'daily'
        ? `no email is sent until ${until.toISOString()}`
        : `no email is sent until Resend allows more, asking again at ${until.toISOString()}`;
    return new MailLimitReached(
      `Resend's ${period} limit is reached, so ${wait} (${answered})`,
      period,
      until,
    );
  }
  if (status === 429) return new MailThrottled(answered, 'everybody');
  if (status === 409 && name === 'concurrent_idempotent_requests')
    return new MailThrottled(answered, 'message');
  // The field it failed can be the sender, which every message shares; only a reused key is surely this one's.
  if (MESSAGE_REFUSALS.has(status))
    return new MailRecipientRefused(answered, 'message', status === 409 ? 'message' : 'unclear');
  // A 4xx refused it; a 5xx, a gateway's among them, or an acceptance naming no message leaves that open.
  const refused = status >= 400 && status < 500;
  // Its `validation_error` under 403 is a sender's domain nobody verified, or an account that may write to its own address alone.
  const everybodys = ACCOUNT_REFUSALS.has(status) && name !== 'validation_error';
  return new MailUnavailable(answered, refused, everybodys ? 'everybody' : 'unclear');
}

import type { IncomingHttpHeaders } from 'node:http';

import { BoundedRequestError, boundedRequest } from '../common/bounded-request';
import { isRecord } from '../common/json-util';
import type { MailTransportConfig } from '../config/env.config';
import { cleanProviderText, MailThrottled, MailUnavailable } from './mail-errors';
import type { MailMessage, MailTransport } from './mailer';

/** A Resend transport's settings, as the environment configures them. */
export type ResendConfig = Extract<MailTransportConfig, { kind: 'resend' }>;

const ERROR_NAME = /^[a-z_]{1,64}$/;

// Resend's error `message` can quote the recipient, so only its machine-readable `name` is kept.
function errorNameOf(json: unknown): string {
  const name = isRecord(json) ? json.name : undefined;
  return typeof name === 'string' && ERROR_NAME.test(name) ? ` ${name}` : '';
}

function retryAfterOf(headers: IncomingHttpHeaders): number | null {
  const value = headers['retry-after'];
  return typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : null;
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
      if (err instanceof BoundedRequestError) throw new MailUnavailable(cleanProviderText(err.message));
      throw err;
    }
    const id = isRecord(answer.json) ? answer.json.id : undefined;
    if (answer.status >= 200 && answer.status < 300 && typeof id === 'string') return id;
    const answered = `Resend answered ${answer.status}${errorNameOf(answer.json)}`;
    if (answer.status === 429) throw new MailThrottled(answered, retryAfterOf(answer.headers));
    throw new MailUnavailable(answered);
  }
}

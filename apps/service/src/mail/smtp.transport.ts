import { createTransport, type NodemailerError, type Transporter } from 'nodemailer';

import { errorMessage } from '../common/error-message';
import type { MailTransportConfig, SmtpTls } from '../config/env.config';
import {
  cleanProviderText,
  MailRecipientRefused,
  MailThrottled,
  MailUnavailable,
  type MailError,
} from './mail-errors';
import type { MailMessage, MailTransport } from './mailer';

/** An SMTP transport's settings, as the environment configures them. */
export type SmtpConfig = Extract<MailTransportConfig, { kind: 'smtp' }>;

const CONNECT_TIMEOUT_MS = 10_000;
const GREETING_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 20_000;
// A reply to the recipient or to the message itself is about this message alone, unless it is 421, which closes the whole session.
const PER_MESSAGE_COMMANDS: ReadonlySet<string> = new Set(['RCPT TO', 'DATA']);
const TLS_LABELS: Record<SmtpTls, string> = {
  implicit: 'TLS',
  starttls: 'STARTTLS',
  'starttls-if-offered': 'STARTTLS when offered',
};

function replyOf(err: NodemailerError): string | null {
  if (!err.responseCode) return null;
  const enhanced = /^\d{3}[ -]([245]\.\d{1,3}\.\d{1,3})\b/.exec(err.response ?? '')?.[1];
  return enhanced ? `${err.responseCode} ${enhanced}` : String(err.responseCode);
}

/** A nodemailer failure as a {@link MailError} naming only the reply codes, or the cleaned reason when there are none: a reply about this message alone fails only it, anything else every message. */
function smtpFailure(err: unknown): MailError {
  const failure = err as NodemailerError;
  const reply = replyOf(failure);
  if (reply && failure.responseCode !== 421 && PER_MESSAGE_COMMANDS.has(failure.command ?? '')) {
    if (!failure.permanent) return new MailThrottled(`the mail server answered ${reply}`);
    const refused = failure.command === 'RCPT TO' ? 'recipient' : 'message';
    return new MailRecipientRefused(`the mail server refused the ${refused} (${reply})`);
  }
  if (failure.code === 'EAUTH') {
    return new MailUnavailable(
      `the mail server refused SMTP_USERNAME and SMTP_PASSWORD${reply ? ` (${reply})` : ''}`,
    );
  }
  if (failure.code === 'ETLS' && failure.command === 'STARTTLS' && reply) {
    return new MailUnavailable(
      `the mail server did not accept STARTTLS, which this port requires (${reply}) — use port 465 or 2465 for TLS from the first byte, or a port it offers STARTTLS on`,
    );
  }
  if (failure.code === 'ETIMEDOUT') {
    return new MailUnavailable(
      'the mail server did not answer in time — this host may block outbound SMTP: use port 2587 or 2525, or RESEND_API_KEY',
    );
  }
  if (reply) return new MailUnavailable(`the mail server answered ${reply}`);
  return new MailUnavailable(cleanProviderText(errorMessage(err)));
}

/** Mail through an SMTP server: one connection per message, its certificate always verified, nothing read from files or URLs. */
export class SmtpTransport implements MailTransport {
  readonly description: string;
  private readonly transporter: Transporter;

  constructor(
    private readonly config: SmtpConfig,
    ehloName: string,
  ) {
    this.description = `from ${config.from.address.split('@')[1]} through ${config.host}:${config.port} (${TLS_LABELS[config.tls]})`;
    this.transporter = createTransport({
      host: config.host,
      port: config.port,
      secure: config.tls === 'implicit',
      requireTLS: config.tls === 'starttls',
      auth: config.auth ? { user: config.auth.username, pass: config.auth.password } : undefined,
      name: ehloName,
      connectionTimeout: CONNECT_TIMEOUT_MS,
      greetingTimeout: GREETING_TIMEOUT_MS,
      socketTimeout: SOCKET_TIMEOUT_MS,
      tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
      disableFileAccess: true,
      disableUrlAccess: true,
      logger: false,
      debug: false,
      pool: false,
    });
  }

  async deliver(message: MailMessage): Promise<string> {
    const { from } = this.config;
    try {
      const info = await this.transporter.sendMail({
        from: { name: from.name, address: from.address },
        to: message.to,
        envelope: { from: from.address, to: [message.to] },
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
      return `the mail server answered "${cleanProviderText(info.response ?? '')}", Message-ID ${info.messageId}`;
    } catch (err) {
      throw smtpFailure(err);
    }
  }

  async verify(): Promise<void> {
    try {
      await this.transporter.verify();
    } catch (err) {
      throw smtpFailure(err);
    }
  }
}

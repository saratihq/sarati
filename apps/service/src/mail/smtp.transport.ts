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

// Its own state, its network or its rules, as against relaying, may stop every message where an unknown or full mailbox stops one.
const OF_THE_SERVER = /^\d{3}[ -](?:[45]\.[37]|4\.[45])\.|\brelay/i;

function replyOf(err: NodemailerError): string | null {
  if (!err.responseCode) return null;
  const enhanced = /^\d{3}[ -]([245]\.\d{1,3}\.\d{1,3})\b/.exec(err.response ?? '')?.[1];
  return enhanced ? `${err.responseCode} ${enhanced}` : String(err.responseCode);
}

/** A nodemailer failure as a {@link MailError} naming only the reply codes, or the cleaned reason when there are none: a reply about this message alone fails only it, one the server's rules may give everybody and a silence after the server let it in leave that open, anything else fails every message. It surely sent nothing unless the message was `handedOver` and no refusal answered it. */
function smtpFailure(err: unknown, handedOver: boolean): MailError {
  const failure = err as NodemailerError;
  const reply = replyOf(failure);
  const surelyUnsent = !handedOver || (failure.responseCode ?? 0) >= 400;
  const concerns = handedOver && !reply ? 'unclear' : 'everybody';
  if (reply && failure.responseCode !== 421 && PER_MESSAGE_COMMANDS.has(failure.command ?? '')) {
    const servers = OF_THE_SERVER.test(failure.response ?? '');
    if (!failure.permanent) {
      return new MailThrottled(`the mail server answered ${reply}`, servers ? 'unclear' : 'message');
    }
    const refused = failure.command === 'RCPT TO' ? 'recipient' : 'message';
    const reason = `the mail server refused the ${refused} (${reply})`;
    if (servers) return new MailRecipientRefused(reason, 'message', 'unclear');
    return new MailRecipientRefused(reason, refused);
  }
  if (failure.code === 'EAUTH') {
    return new MailUnavailable(
      `the mail server refused SMTP_USERNAME and SMTP_PASSWORD${reply ? ` (${reply})` : ''}`,
      surelyUnsent,
    );
  }
  if (failure.code === 'ETLS' && failure.command === 'STARTTLS' && reply) {
    return new MailUnavailable(
      `the mail server did not accept STARTTLS, which this port requires (${reply}) — use port 465 or 2465 for TLS from the first byte, or a port it offers STARTTLS on`,
      surelyUnsent,
    );
  }
  if (failure.code === 'ETIMEDOUT') {
    return new MailUnavailable(
      'the mail server did not answer in time — this host may block outbound SMTP: use port 2587 or 2525, or RESEND_API_KEY',
      surelyUnsent,
      concerns,
    );
  }
  if (reply) return new MailUnavailable(`the mail server answered ${reply}`, surelyUnsent);
  return new MailUnavailable(cleanProviderText(errorMessage(err)), surelyUnsent, concerns);
}

/** Mail through an SMTP server: one connection per message, its certificate always verified, nothing read from files or URLs. */
export class SmtpTransport implements MailTransport {
  readonly description: string;

  constructor(
    private readonly config: SmtpConfig,
    private readonly ehloName: string,
  ) {
    this.description = `from ${config.from.address.split('@')[1]} through ${config.host}:${config.port} (${TLS_LABELS[config.tls]})`;
  }

  private transporter(): Transporter {
    const { config, ehloName } = this;
    return createTransport({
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
    const transporter = this.transporter();
    // nodemailer opens the message only once the server has let it in, just before it names the sender.
    let handedOver = false;
    transporter.use('stream', (mail, done) => {
      mail.message.processFunc((body) => {
        handedOver = true;
        return body;
      });
      done();
    });
    try {
      const info = await transporter.sendMail({
        from: { name: from.name, address: from.address },
        to: message.to,
        envelope: { from: from.address, to: [message.to] },
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
      return `the mail server answered "${cleanProviderText(info.response ?? '')}", Message-ID ${info.messageId}`;
    } catch (err) {
      throw smtpFailure(err, handedOver);
    }
  }

  async verify(): Promise<void> {
    try {
      await this.transporter().verify();
    } catch (err) {
      throw smtpFailure(err, false);
    }
  }
}

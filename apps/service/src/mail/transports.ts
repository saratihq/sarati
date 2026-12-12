import { isIP } from 'node:net';

import type { EnvConfig } from '../config/env.config';
import { Mailer, type MailTransport } from './mailer';
import { ResendTransport } from './resend.transport';
import { SmtpTransport } from './smtp.transport';

// An SMTP client greets with a host name, or an address literal in brackets.
function ehloName(frontendUrl: string): string {
  const host = new URL(frontendUrl).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) === 4) return `[${host}]`;
  return isIP(host) === 6 ? `[IPv6:${host}]` : host;
}

function transportFor(env: Pick<EnvConfig, 'mailTransport' | 'frontendUrl'>): MailTransport | null {
  const config = env.mailTransport;
  if (config.kind === 'smtp') return new SmtpTransport(config, ehloName(env.frontendUrl));
  if (config.kind === 'resend') return new ResendTransport(config);
  return null;
}

/** The mailer for this instance's configured transport, or one that sends nothing when there is none. */
export function mailerFor(env: Pick<EnvConfig, 'mailTransport' | 'frontendUrl'>): Mailer {
  return new Mailer(transportFor(env));
}

import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';

import {
  assertMailOrigin,
  DEFAULT_CLIENT_ORIGIN,
  environmentOf,
  mailTransportOf,
} from '../config/env.config';
import { testMail } from '../mail/templates/test-mail';
import { mailerFor } from '../mail/transports';
import { fail, runCli } from './operator-cli';

const USAGE = 'Usage: sarati-test-mail <address>';

// Sends through the transport the service's own environment configures, so a message that arrives proves the service's mail works.
async function main(): Promise<void> {
  const [to, ...extra] = process.argv.slice(2);
  if (!to || extra.length > 0) fail(USAGE);
  Logger.overrideLogger(false);
  const mailTransport = mailTransportOf(process.env, environmentOf(process.env) === 'production');
  if (mailTransport.kind === 'none') {
    fail(
      'No email transport is configured — set SMTP_HOST or RESEND_API_KEY with EMAIL_FROM where the service runs.',
    );
  }
  const frontendUrl = process.env.FRONTEND_URL || DEFAULT_CLIENT_ORIGIN;
  assertMailOrigin(frontendUrl);
  const ref = randomUUID();
  const receipt = await mailerFor({ mailTransport, frontendUrl }).send({
    purpose: 'test',
    ref,
    to,
    idempotencyKey: `test:${ref}`,
    ...testMail(frontendUrl),
  });
  if (receipt.sent) process.stdout.write(`Sent the test message (${receipt.id}).\n`);
}

runCli(main);

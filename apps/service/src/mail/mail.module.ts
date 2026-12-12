import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../config/env.config';
import { Mailer } from './mailer';
import { mailerFor } from './transports';

/** This instance's outgoing mail: one {@link Mailer} over SMTP, Resend or nothing, as the environment says. */
@Module({
  providers: [
    {
      provide: Mailer,
      inject: [ConfigService],
      useFactory: (config: ConfigService<{ env: EnvConfig }, true>) =>
        mailerFor(config.get('env', { infer: true })),
    },
  ],
  exports: [Mailer],
})
export class MailModule {}

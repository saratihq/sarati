import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../../config/env.config';
import { MailModule } from '../../mail/mail.module';
import { OrgsModule } from '../../orgs/orgs.module';
import { AuthModule } from '../auth.module';
import { EmailChallenges } from '../email-challenges';
import { AccountPasswordController } from './account-password.controller';
import { AccountProfileController } from './account-profile.controller';
import { AdmissionService } from './admission.service';
import { DisposableDomains } from './disposable-domains';
import { LocalAuthController } from './local-auth.controller';
import { LocalAuthService } from './local-auth.service';
import { PasswordsService } from './passwords.service';
import { ProfileService } from './profile.service';
import { ResetCodes } from './reset-codes';

/**
 * Registration and login live here rather than in AuthModule: they need the org invite path, and
 * OrgsModule already imports AuthModule. Sessions themselves stay in AuthModule, whose guard reads them.
 */
@Module({
  imports: [AuthModule, OrgsModule, MailModule],
  controllers: [LocalAuthController, AccountPasswordController, AccountProfileController],
  providers: [
    LocalAuthService,
    AdmissionService,
    EmailChallenges,
    PasswordsService,
    ProfileService,
    ResetCodes,
    {
      provide: DisposableDomains,
      inject: [ConfigService],
      useFactory: (config: ConfigService<{ env: EnvConfig }, true>) =>
        config.get('env', { infer: true }).openSignup ? DisposableDomains.load() : DisposableDomains.none(),
    },
  ],
  exports: [AdmissionService, ResetCodes],
})
export class LocalAuthModule {}

import { Module } from '@nestjs/common';

import { MailModule } from '../../mail/mail.module';
import { OrgsModule } from '../../orgs/orgs.module';
import { AuthModule } from '../auth.module';
import { EmailChallenges } from '../email-challenges';
import { AccountPasswordController } from './account-password.controller';
import { AdmissionService } from './admission.service';
import { LocalAuthController } from './local-auth.controller';
import { LocalAuthService } from './local-auth.service';
import { PasswordsService } from './passwords.service';
import { ResetCodes } from './reset-codes';

/**
 * Registration and login live here rather than in AuthModule: they need the org invite path, and
 * OrgsModule already imports AuthModule. Sessions themselves stay in AuthModule, whose guard reads them.
 */
@Module({
  imports: [AuthModule, OrgsModule, MailModule],
  controllers: [LocalAuthController, AccountPasswordController],
  providers: [LocalAuthService, AdmissionService, EmailChallenges, PasswordsService, ResetCodes],
  exports: [AdmissionService],
})
export class LocalAuthModule {}

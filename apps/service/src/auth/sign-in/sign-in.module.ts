import { Module } from '@nestjs/common';

import { MailModule } from '../../mail/mail.module';
import { OrgsModule } from '../../orgs/orgs.module';
import { AuthModule } from '../auth.module';
import { LocalAuthModule } from '../local/local-auth.module';
import { FlowBotChecks } from './flow-bot-checks';
import { SignInConnectors } from './sign-in-connectors';
import { SignInLinkController } from './sign-in-link.controller';
import { SignInReverifyController } from './sign-in-reverify.controller';
import { SecondFactorSignIn } from './second-factor-sign-in.service';
import { SecondFactorController } from './second-factor.controller';
import { SignInController } from './sign-in.controller';
import { SignInService } from './sign-in.service';
import { UnconnectedAccountsNotice } from './unconnected-accounts.notice';

/** Sign-in through an outside provider — the `OIDC_*` door, Google and GitHub; it admits accounts through LocalAuthModule's seam and joins orgs through OrgsModule's. */
@Module({
  imports: [AuthModule, OrgsModule, LocalAuthModule, MailModule],
  controllers: [SignInController, SignInLinkController, SignInReverifyController, SecondFactorController],
  providers: [SignInConnectors, FlowBotChecks, SignInService, UnconnectedAccountsNotice, SecondFactorSignIn],
})
export class SignInModule {}

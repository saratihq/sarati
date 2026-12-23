import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AccountsService } from '../accounts/accounts.service';
import { ApiKeysService } from '../api-keys/api-keys.service';
import { ApiKeyVerifier } from '../api-keys/api-key.verifier';
import type { EnvConfig } from '../config/env.config';
import { MailModule } from '../mail/mail.module';
import { AgentTokenVerifier } from '../mcp-auth/agent-token.verifier';
import { AuthController } from './auth.controller';
import { ScopeEnforcer } from './scope-enforcer';
import { AuthGuard } from './auth.guard';
import { RequestLimits } from './request-limits';
import { BotCheck } from './bot-check';
import { BreachedPasswords } from './local/breached-passwords';
import { PasswordBreaches } from './local/password-breaches';
import { PwnedPasswords } from './local/pwned-passwords';
import { SignInFailures } from './local/sign-in-failures';
import { AccountSessionsController } from './sessions/account-sessions.controller';
import { AuthSweeper } from './sessions/auth-sweeper';
import { SessionRefreshController } from './sessions/session-refresh.controller';
import { SessionStore } from './sessions/session-store';
import { LocalSessionVerifier } from './sessions/session.verifier';
import { SessionsController } from './sessions/sessions.controller';
import { TOKEN_VERIFIERS } from './token-verifier';
import { TwoStepController } from './two-step/two-step.controller';
import { TwoStepService } from './two-step/two-step.service';
import { UserProvisioningService } from './user-provisioning.service';

@Module({
  imports: [MailModule],
  controllers: [
    AuthController,
    SessionRefreshController,
    SessionsController,
    AccountSessionsController,
    TwoStepController,
  ],
  providers: [
    // Read once at boot: a missing or damaged list stops the service rather than let a password go unchecked.
    { provide: BreachedPasswords, useFactory: () => BreachedPasswords.load() },
    {
      provide: PasswordBreaches,
      inject: [BreachedPasswords, ConfigService],
      useFactory: (list: BreachedPasswords, config: ConfigService<{ env: EnvConfig }, true>) =>
        new PasswordBreaches(list, new PwnedPasswords(config.get('env', { infer: true }).pwnedPasswordsUrl)),
    },
    SignInFailures,
    BotCheck,
    AccountsService,
    LocalSessionVerifier,
    SessionStore,
    TwoStepService,
    AuthSweeper,
    ApiKeysService,
    ApiKeyVerifier,
    AgentTokenVerifier,
    UserProvisioningService,
    ScopeEnforcer,
    RequestLimits,
    AuthGuard,
    // Tried in order; each owns a distinct token shape or issuer.
    {
      provide: TOKEN_VERIFIERS,
      inject: [ApiKeyVerifier, AgentTokenVerifier, LocalSessionVerifier],
      useFactory: (apiKey: ApiKeyVerifier, agent: AgentTokenVerifier, local: LocalSessionVerifier) => [
        apiKey,
        agent,
        local,
      ],
    },
  ],
  // ScopeEnforcer, SessionStore and RequestLimits must stay exported — AuthGuard depends on them in every module that guards a controller.
  exports: [
    AuthGuard,
    ScopeEnforcer,
    SessionStore,
    RequestLimits,
    TwoStepService,
    PasswordBreaches,
    SignInFailures,
    BotCheck,
    UserProvisioningService,
    ApiKeysService,
    AccountsService,
    TOKEN_VERIFIERS,
  ],
})
export class AuthModule {}

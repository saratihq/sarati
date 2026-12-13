import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { validateEnv, type EnvConfig } from '../../config/env.config';
import type { MailDispatcher } from '../../mail/mail-dispatcher';
import type { Mailer } from '../../mail/mailer';
import type { OrgManagementService } from '../../orgs/org-management.service';
import type { EmailChallenges } from '../email-challenges';
import type { BotCheck } from '../bot-check';
import type { SessionStore } from '../sessions/session-store';
import type { AdmissionService } from './admission.service';
import { LocalAuthService } from './local-auth.service';
import type { PasswordBreaches } from './password-breaches';
import type { ResetCodes } from './reset-codes';
import type { SignInFailures } from './sign-in-failures';

const TERMS = 'https://example.com/legal/terms';
const PRIVACY = 'https://example.com/legal/privacy';

function linksFor(raw: Record<string, string>) {
  const env = validateEnv(raw);
  const config = { get: () => env } as unknown as ConfigService<{ env: EnvConfig }, true>;
  return new LocalAuthService(
    {} as DataSource,
    config,
    {} as OrgManagementService,
    {} as AdmissionService,
    {} as SessionStore,
    {} as EmailChallenges,
    {} as PasswordBreaches,
    {} as SignInFailures,
    {} as ResetCodes,
    {} as Mailer,
    {} as MailDispatcher,
    {} as BotCheck,
  ).signInLinks;
}

describe('LocalAuthService.signInLinks', () => {
  it('carries a key only for each link the instance sets', () => {
    expect(linksFor({})).toEqual({});
    expect(linksFor({ TERMS_URL: TERMS })).toEqual({ terms_url: TERMS });
    expect(linksFor({ PRIVACY_POLICY_URL: PRIVACY })).toEqual({ privacy_policy_url: PRIVACY });
    expect(linksFor({ TERMS_URL: TERMS, PRIVACY_POLICY_URL: PRIVACY })).toEqual({
      terms_url: TERMS,
      privacy_policy_url: PRIVACY,
    });
  });
});

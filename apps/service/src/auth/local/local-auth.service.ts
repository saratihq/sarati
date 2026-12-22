import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { ownAddressSql } from '../../accounts/own-address';
import { DomainError } from '../../common/domain-error';
import type { EnvConfig, OpenDoor } from '../../config/env.config';
import type { SignInProviderId } from '../../config/sign-in-providers';
import { UserEntity } from '../../database/entities/user.entity';
import { MailDispatcher } from '../../mail/mail-dispatcher';
import { type PauseDetails, pauseDetails } from '../../mail/mail-pause';
import { Mailer } from '../../mail/mailer';
import { deliverableAddress, heldAddress } from '../../mail/recipient';
import { accountExistsMail } from '../../mail/templates/account-exists';
import { signUpCodeMail } from '../../mail/templates/sign-up-code';
import { OrgManagementService } from '../../orgs/org-management.service';
import { BotCheck } from '../bot-check';
import { breachRecheckDue } from '../credentials';
import {
  type ChallengeSend,
  EmailChallenges,
  type PendingCode,
  pendingOf,
  tooManyCodes,
} from '../email-challenges';
import type { IssuedSession } from '../sessions/issued-session';
import type { SessionMeta } from '../sessions/refresh-cookie';
import {
  isSecondFactorStep,
  type Minted,
  type SecondFactorStep,
  SessionStore,
} from '../sessions/session-store';
import { holderAt } from '../ways-in';
import { cleanName } from './account-name';
import { type Admission, AdmissionService, vouchedAt } from './admission.service';
import { PasswordBreaches } from './password-breaches';
import { assertNewPassword } from './new-password';
import { hashPassword } from './password';
import { ResetCodes } from './reset-codes';
import { SignInFailures } from './sign-in-failures';

/** A sign-in's answer: a new session's access token, and its refresh cookie the response sets. */
export type SessionGrant = IssuedSession & {
  user: { id: string; email: string; name: string };
  /** The org an invite carried through sign-in just joined, so the client can open it. */
  joined_org_id?: string;
};

/** What a sign-in answers: its session, or the second-factor step its account waits at. */
export type SignInAnswer = SessionGrant | SecondFactorStep;

/** The pages the sign-in screen links to; a key is present only when its setting is. */
export interface SignInLinks {
  /** TERMS_URL. */
  terms_url?: string;
  /** PRIVACY_POLICY_URL. */
  privacy_policy_url?: string;
}

interface SignUp {
  email: string;
  name: string | null;
  hashedPassword: string | null;
  admission: Admission;
}

/** How a new account holds its address: confirmed, as the first account or by its code, or vouched for by an invite while the instance sends no mail. */
type Holding = 'confirmed' | 'vouched';

function invalidCredentials(): DomainError {
  return new DomainError(
    'That email and password do not match an account, or password sign-in is paused after too many tries.',
    401,
    { code: 'invalid_credentials' },
  );
}

function emailTaken(): DomainError {
  return new DomainError('An account with that email already exists — sign in instead.', 409, {
    code: 'email_taken',
  });
}

/** Email + password: a sign-up the one admission rule admits, its address proven by an emailed code when the instance sends mail, then signed sessions. */
@Injectable()
export class LocalAuthService {
  private readonly logger = new Logger(LocalAuthService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly orgManagement: OrgManagementService,
    private readonly admission: AdmissionService,
    private readonly sessions: SessionStore,
    private readonly challenges: EmailChallenges,
    private readonly breaches: PasswordBreaches,
    private readonly failures: SignInFailures,
    private readonly resetCodes: ResetCodes,
    private readonly mailer: Mailer,
    private readonly dispatcher: MailDispatcher,
    private readonly botCheck: BotCheck,
  ) {}

  /** Whether this instance offers local login at all — the client asks before drawing a form. */
  get enabled(): boolean {
    return this.config.get('env', { infer: true }).localAuthEnabled;
  }

  /** The providers this instance signs in through, in the order the sign-in screen shows them. */
  get providers(): SignInProviderId[] {
    return this.config.get('env', { infer: true }).signInProviders.map((provider) => provider.id);
  }

  /** Whether this instance sends mail, so a sign-up through an invite confirms its address with an emailed code. */
  get emailDelivery(): boolean {
    return this.mailer.delivers;
  }

  /** Why this instance sends no mail for now and for how many seconds, as a refusal names it, or null while it sends — the same for every caller. */
  get emailPaused(): PauseDetails | null {
    const paused = this.mailer.pause;
    return paused && pauseDetails(paused);
  }

  /** The doors OPEN_SIGNUP opens to strangers; empty while it is off. */
  get openSignupDoors(): readonly OpenDoor[] {
    return this.config.get('env', { infer: true }).openSignupDoors;
  }

  /** Whether SIGNUP_ALLOWED_DOMAINS narrows those doors to some domains, never which. */
  get openSignupNarrowed(): boolean {
    return this.config.get('env', { infer: true }).signupAllowedDomainList.length > 0;
  }

  /** The Turnstile site key the sign-in screen renders its widget with, or null when there is no bot check. */
  get botCheckSiteKey(): string | null {
    return this.botCheck.siteKey;
  }

  get signInLinks(): SignInLinks {
    const { termsUrl, privacyPolicyUrl } = this.config.get('env', { infer: true });
    return {
      ...(termsUrl ? { terms_url: termsUrl } : {}),
      ...(privacyPolicyUrl ? { privacy_policy_url: privacyPolicyUrl } : {}),
    };
  }

  /** True while the instance has no users and a first-party sign-in can make its first account. */
  async awaitingBootstrap(): Promise<boolean> {
    const env = this.config.get('env', { infer: true });
    if (!env.localAuthEnabled && env.signInProviders.length === 0) return false;
    return (await this.dataSource.manager.count(UserEntity)) === 0;
  }

  /** A sign-up the one admission rule admits, past the bot check where there is one: the first account opens at once, confirmed, and so does one through an invite while the instance sends no mail, which the rule admits only while OPEN_SIGNUP is off, its address only vouched for; otherwise it waits for the code emailed to its address, and an address whose mailbox an account holds confirmed is told so by email instead, behind the same answer, while one an account only vouched for is sent its code. */
  async register(input: {
    email: string;
    password: string;
    name?: string;
    inviteToken?: string;
    botToken?: string;
    meta: SessionMeta;
  }): Promise<SignInAnswer | PendingCode> {
    this.assertEnabled();
    const email = deliverableAddress(input.email);
    await assertNewPassword(input.password, this.breaches);
    await this.botCheck.assertPassed(input.botToken, 'sign_up', input.meta.ip);
    const hashedPassword = await hashPassword(input.password);
    const name = cleanName(input.name ?? '') || null;
    const inviteToken = input.inviteToken?.trim() || null;

    const outcome = await this.admission.admitting(
      async (em): Promise<{ grant: SignInAnswer } | { send: ChallengeSend }> => {
        const admission = await this.admission.decide(em, { door: 'password', email, inviteToken });
        const opens = openedAs(admission, this.mailer.delivers);
        if (opens) {
          return {
            grant: await this.openAccount(em, { email, name, hashedPassword, admission }, opens, input.meta),
          };
        }
        await this.grantInviteMail(em, admission);
        const send = await this.challenges.issue(em, {
          purpose: 'sign_up',
          email,
          network: input.meta.network,
          userId: null,
          withCode: !(await this.admission.holds(em, email)),
          inviteToken,
          signUp: { name: name ?? '', hashedPassword },
        });
        return { send };
      },
    );
    if ('grant' in outcome) return outcome.grant;
    this.mail(outcome.send);
    return pendingOf(outcome.send);
  }

  /** Open the account a sign-up's emailed code proves, if the one admission rule still admits it and no account has taken its address meanwhile. */
  async verify(input: { challengeId: string; code: string; meta: SessionMeta }): Promise<SignInAnswer> {
    this.assertEnabled();
    const proof = await this.challenges.judge(input.challengeId, 'sign_up', input.code);
    return this.admission.admitting(async (em) => {
      const spent = await this.challenges.consume(em, proof);
      const admission = await this.admission.decide(em, {
        door: 'password',
        email: spent.email,
        inviteToken: spent.inviteToken,
      });
      return this.openAccount(
        em,
        { email: spent.email, name: spent.name, hashedPassword: spent.hashedPassword, admission },
        'confirmed',
        input.meta,
      );
    });
  }

  /** Email a sign-up's code again, the one before it dead, while the one admission rule still admits it. */
  async resend(challengeId: string): Promise<PendingCode> {
    this.assertEnabled();
    const challenge = await this.challenges.waiting(challengeId, 'sign_up');
    const send = await this.admission.admitting(async (em) => {
      await this.admission.decide(em, {
        door: 'password',
        email: challenge.email,
        inviteToken: challenge.inviteToken,
      });
      return this.challenges.resend(em, challenge);
    });
    this.mail(send);
    return pendingOf(send);
  }

  /** Sign in with a password to the one account whose address the typed one is (constitution row 20), still that account when its session opens (`SignInFailures.settle`), unless its address's password sign-in is paused, or the password turns out breached, which opens no session; an account with two-step on gets its second-factor step instead. */
  async login(email: string, password: string, meta: SessionMeta): Promise<SignInAnswer> {
    this.assertEnabled();
    const user = await this.dataSource.manager
      .createQueryBuilder(UserEntity, 'u')
      .where(`lower(u.email) = :email AND ${ownAddressSql('u', ':openSignup')}`, {
        email: heldAddress(email),
        openSignup: this.config.get('env', { infer: true }).openSignup,
      })
      .getOne();
    const proven = await this.failures.check(email, password, user);
    if (!proven || !user) throw invalidCredentials();
    if (breachRecheckDue(user)) await this.resetCodes.recheckAtSignIn(user, password, meta);
    const opened = await this.failures.settle(proven, async (em) => {
      const session = await this.sessions.open(
        user.id,
        { method: 'password', checkedHash: user.hashedPassword },
        meta,
        em,
      );
      if (typeof session === 'string') throw invalidCredentials();
      return session;
    });
    if (!opened) throw invalidCredentials();
    return answerSignIn(opened, user, null);
  }

  private async openAccount(
    em: EntityManager,
    signUp: SignUp,
    holding: Holding,
    meta: SessionMeta,
  ): Promise<SignInAnswer> {
    const vouched = holding === 'vouched';
    if (await this.admission.holds(em, signUp.email)) throw emailTaken();
    if (vouched && (await vouchedAt(em, signUp.email))) throw emailTaken();
    const user = await this.admission.createAccount(em, {
      email: signUp.email,
      name: signUp.name || signUp.email.split('@')[0] || 'Owner',
      hashedPassword: signUp.hashedPassword,
      emailVerified: !vouched,
      emailVouched: vouched,
      identity: null,
      admission: signUp.admission,
    });
    const invite = signUp.admission.invite;
    const joined = invite ? await this.orgManagement.redeemInvite(em, user.id, invite) : null;
    this.logger.log(`local account ${user.id} created`);
    return answerSignIn(await this.sessions.create(em, user.id, { method: 'password' }, meta), user, joined);
  }

  // An invite never emailed takes its place in its inviter's daily invite emails when a sign-up through it is first emailed.
  private async grantInviteMail(em: EntityManager, admission: Admission): Promise<void> {
    if (!admission.invite) return;
    const capped = await this.orgManagement.grantInviteMail(em, admission.invite, admission.root);
    if (!capped) return;
    this.logger.warn(
      `A sign-up through invite ${admission.invite.invite.id} was not emailed: ${capped.reason}`,
    );
    throw tooManyCodes(capped.retryAfterS);
  }

  private mail(send: ChallengeSend): void {
    const { frontendUrl } = this.config.get('env', { infer: true });
    const envelope = (purpose: 'sign_up_code' | 'account_exists') => ({
      purpose,
      ref: send.id,
      to: send.email,
      idempotencyKey: `${purpose}:${send.id}:${send.sendNumber}`,
    });
    const code = send.code;
    if (code !== null) {
      this.dispatcher.dispatch(envelope('sign_up_code'), () =>
        Promise.resolve(signUpCodeMail({ code, validForS: send.expiresInS, frontendUrl })),
      );
      return;
    }
    this.dispatcher.dispatch(envelope('account_exists'), async () => {
      const holder = await holderAt(
        this.dataSource.manager,
        this.config.get('env', { infer: true }),
        send.email,
      );
      return accountExistsMail({
        ways: holder?.ways ?? [],
        heldAs: holder && holder.address !== send.email ? holder.address : null,
        inviteToken: send.inviteToken,
        frontendUrl,
      });
    });
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new DomainError('This instance signs in through its identity provider.', 404, {
        code: 'local_auth_disabled',
      });
    }
  }
}

// The first account opens confirmed, and an invite opens vouched while the instance sends no mail; anything else waits for its code.
function openedAs(admission: Admission, delivers: boolean): Holding | null {
  if (admission.via === 'first_account') return 'confirmed';
  return admission.via === 'invite' && !delivers ? 'vouched' : null;
}

/** A sign-in's answer for `user` from what it opened: its session, with the org an invite it carried joined, or its second-factor step, which names nothing about the account. */
export function answerSignIn(
  minted: Minted,
  user: UserEntity,
  joined: { org_id: string } | null,
): SignInAnswer {
  return isSecondFactorStep(minted) ? minted : grantSession(minted, user, joined);
}

/** A sign-in's answer for `user` from the session it opened, and the org an invite it carried joined. */
export function grantSession(
  issued: IssuedSession,
  user: UserEntity,
  joined: { org_id: string } | null,
): SessionGrant {
  return {
    ...issued,
    user: { id: user.id, email: user.email ?? '', name: user.name ?? '' },
    ...(joined ? { joined_org_id: joined.org_id } : {}),
  };
}

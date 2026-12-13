import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { DomainError } from '../../common/domain-error';
import type { EnvConfig } from '../../config/env.config';
import { UserEntity } from '../../database/entities/user.entity';
import { rawQuery } from '../../database/raw-query';
import { MailDispatcher } from '../../mail/mail-dispatcher';
import { Mailer } from '../../mail/mailer';
import { deliverableAddress, heldAddress } from '../../mail/recipient';
import { accountExistsMail, type WaysIn } from '../../mail/templates/account-exists';
import { signUpCodeMail } from '../../mail/templates/sign-up-code';
import { OrgManagementService } from '../../orgs/org-management.service';
import { type ChallengeSend, EmailChallenges, tooManyCodes } from '../email-challenges';
import { RESEND_AFTER_MS } from '../limits';
import type { SessionMeta } from '../sessions/refresh-cookie';
import { type IssuedSession, SessionStore } from '../sessions/session-store';
import { type Admission, AdmissionService } from './admission.service';
import { MIN_PASSWORD_LENGTH, hashPassword, verifyPassword } from './password';

/** A password never verified against a real hash still costs time, so login cannot be an account oracle. */
const DUMMY_HASH =
  'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** A sign-in's answer: a new session's access token, and its refresh cookie the response sets. */
export type SessionGrant = IssuedSession & {
  user: { id: string; email: string; name: string };
  /** The org an invite carried through sign-in just joined, so the client can open it. */
  joined_org_id?: string;
};

/** A sign-up waiting for the code emailed to its address — the same answer whether or not that address already has an account. */
export interface PendingSignUp {
  /** The challenge its code answers. */
  challenge_id: string;
  /** Seconds until it may be sent again. */
  resend_after: number;
  /** Seconds the code just sent works for. */
  expires_in: number;
  /** How many more times it may be sent. */
  resends_left: number;
}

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

function emailTaken(): DomainError {
  return new DomainError('An account with that email already exists — sign in instead.', 409, {
    code: 'email_taken',
  });
}

function pendingOf(send: ChallengeSend): PendingSignUp {
  return {
    challenge_id: send.id,
    resend_after: RESEND_AFTER_MS / 1000,
    expires_in: send.expiresInS,
    resends_left: send.sendsLeft,
  };
}

/** Email + password for self-host: a bootstrap-or-invite sign-up, its address proven by an emailed code when the instance sends mail, then signed sessions. */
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
    private readonly mailer: Mailer,
    private readonly dispatcher: MailDispatcher,
  ) {}

  /** Whether this instance offers local login at all — the client asks before drawing a form. */
  get enabled(): boolean {
    return this.config.get('env', { infer: true }).localAuthEnabled;
  }

  /** Whether browser single sign-on is configured. */
  get ssoEnabled(): boolean {
    return this.config.get('env', { infer: true }).oidcSignInEnabled;
  }

  /** Whether this instance sends mail, so a sign-up through an invite confirms its address with an emailed code. */
  get emailDelivery(): boolean {
    return this.mailer.delivers;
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
    if (!env.localAuthEnabled && !env.oidcSignInEnabled) return false;
    return (await this.dataSource.manager.count(UserEntity)) === 0;
  }

  /** A sign-up the one admission rule admits: the first account opens at once, and so does one through an invite while the instance sends no mail; through an invite otherwise it waits for the code emailed to its address, and an address that already has an account is told so by email instead, behind the same answer. */
  async register(input: {
    email: string;
    password: string;
    name?: string;
    inviteToken?: string;
    meta: SessionMeta;
  }): Promise<SessionGrant | PendingSignUp> {
    this.assertEnabled();
    const email = deliverableAddress(input.email);
    this.assertPasswordUsable(input.password);
    const hashedPassword = await hashPassword(input.password);
    const name = cleanName(input.name ?? '') || null;
    const inviteToken = input.inviteToken?.trim() || null;

    const outcome = await this.admission.admitting(
      async (em): Promise<{ grant: SessionGrant } | { send: ChallengeSend }> => {
        const admission = await this.admission.decide(em, { door: 'password', email, inviteToken });
        if (!admission.invite || !this.mailer.delivers) {
          return {
            grant: await this.openAccount(em, { email, name, hashedPassword, admission }, input.meta),
          };
        }
        await this.grantInviteMail(em, admission);
        const send = await this.challenges.issue(em, {
          purpose: 'sign_up',
          email,
          held: await this.admission.addressHeld(em, email),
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
  async verify(input: { challengeId: string; code: string; meta: SessionMeta }): Promise<SessionGrant> {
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
        input.meta,
      );
    });
  }

  /** Email a sign-up's code again, the one before it dead, while the one admission rule still admits it. */
  async resend(challengeId: string): Promise<PendingSignUp> {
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

  async login(email: string, password: string, meta: SessionMeta): Promise<SessionGrant> {
    this.assertEnabled();
    const user = await this.dataSource.manager
      .createQueryBuilder(UserEntity, 'u')
      .where('lower(u.email) = :email AND u.email_verified', { email: heldAddress(email) })
      .getOne();
    // Hash even when the account is unknown, so the response time reveals nothing.
    const ok = await verifyPassword(password, user?.hashedPassword ?? DUMMY_HASH);
    const opened =
      user && ok
        ? await this.sessions.open(user.id, { method: 'password' }, meta, user.hashedPassword)
        : null;
    if (!user || !opened) {
      throw new DomainError('That email and password do not match an account.', 401, {
        code: 'invalid_credentials',
      });
    }
    return grantSession(opened, user, null);
  }

  private async openAccount(em: EntityManager, signUp: SignUp, meta: SessionMeta): Promise<SessionGrant> {
    if (await this.admission.addressHeld(em, signUp.email)) throw emailTaken();
    const user = await this.admission.createAccount(em, {
      email: signUp.email,
      name: signUp.name || signUp.email.split('@')[0] || 'Owner',
      hashedPassword: signUp.hashedPassword,
      emailVerified: true,
      identity: null,
      admission: signUp.admission,
    });
    const invite = signUp.admission.invite;
    const joined = invite ? await this.orgManagement.redeemInvite(em, user.id, invite) : null;
    this.logger.log(`local account ${user.id} created`);
    return grantSession(await this.sessions.create(em, user.id, { method: 'password' }, meta), user, joined);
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
    this.dispatcher.dispatch(envelope('account_exists'), async () =>
      accountExistsMail({ ways: await this.waysIn(send.email), inviteToken: send.inviteToken, frontendUrl }),
    );
  }

  private async waysIn(email: string): Promise<WaysIn> {
    const [row] = await rawQuery<WaysIn>(
      this.dataSource.manager,
      `SELECT u.hashed_password IS NOT NULL AS password,
              EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id) AS "singleSignOn"
         FROM users u WHERE lower(u.email) = $1 AND u.email_verified`,
      [email],
    );
    return row ?? { password: false, singleSignOn: false };
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new DomainError('This instance signs in through its identity provider.', 404, {
        code: 'local_auth_disabled',
      });
    }
  }

  private assertPasswordUsable(password: string): void {
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new DomainError(
        `Use at least ${MIN_PASSWORD_LENGTH} characters — length matters more than symbols.`,
        400,
        { code: 'password_too_short' },
      );
    }
  }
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

/** A display name without control or format characters, which would garble or reverse it wherever it is shown. */
export function cleanName(raw: string): string {
  return raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
}

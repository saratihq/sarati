import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { liveAccountSql } from '../../accounts/deleted-user';
import { DomainError } from '../../common/domain-error';
import type { EnvConfig } from '../../config/env.config';
import { UserEntity } from '../../database/entities/user.entity';
import { newId } from '../../database/ids';
import { rawQuery } from '../../database/raw-query';
import { sqlOver } from '../../database/sql-port';
import { MailDispatcher } from '../../mail/mail-dispatcher';
import { deliverableAddress } from '../../mail/recipient';
import { passwordChangedMail, type PasswordChange } from '../../mail/templates/password';
import { BotCheck } from '../bot-check';
import { writePassword } from '../credentials';
import { codeExpired, EmailChallenges, type PendingCode, pendingOf } from '../email-challenges';
import { assertRecentlyVerified } from '../reverification';
import type { SessionMeta } from '../sessions/refresh-cookie';
import { sessionEnded, type SessionPrincipal } from '../sessions/session-principal';
import { SessionStore } from '../sessions/session-store';
import { AdmissionService } from './admission.service';
import { PasswordBreaches } from './password-breaches';
import { grantSession, type SessionGrant } from './local-auth.service';
import { assertNewPassword } from './new-password';
import { hashPassword } from './password';
import { ResetCodes } from './reset-codes';
import { SignInFailures } from './sign-in-failures';

/** An account a reset may be for, and whether it signs in only through this instance's identity provider, which then stays its only way in. */
interface ResetHolder {
  id: string;
  follows_provider: boolean;
}

// No password and an identity at this instance's identity provider (`issuer`): a password beside it would outlive the provider's MFA and offboarding.
const followsProviderSql = (u: string, issuer: string): string =>
  `${u}.hashed_password IS NULL AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = ${u}.id AND i.issuer = ${issuer})`;

/** A new password by an emailed code, or from Settings; each write ends the account's other sessions and is emailed to it. */
@Injectable()
export class PasswordsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly admission: AdmissionService,
    private readonly sessions: SessionStore,
    private readonly challenges: EmailChallenges,
    private readonly resetCodes: ResetCodes,
    private readonly breaches: PasswordBreaches,
    private readonly failures: SignInFailures,
    private readonly dispatcher: MailDispatcher,
    private readonly botCheck: BotCheck,
  ) {}

  private get env(): EnvConfig {
    return this.config.get('env', { infer: true });
  }

  /** Start a reset for `email`, past the bot check where there is one — a code for an account that may take a password, a note for one that signs in only through the identity provider, nothing for an address with no account — behind the same answer for every address; the account is read under `7302`, so a deletion marked first leaves its address one with no account, and one marked after ends the challenge. */
  async requestReset(email: string, meta: SessionMeta, botToken?: string): Promise<PendingCode> {
    this.assertResetAvailable();
    const address = deliverableAddress(email);
    await this.botCheck.assertPassed(botToken, 'password_reset', meta.ip);
    const send = await this.admission.admitting(async (em) => {
      const holder = await this.resetHolder(em, address, null);
      return this.resetCodes.issue(
        em,
        address,
        meta,
        holder && { userId: holder.id, withCode: !holder.follows_provider },
      );
    });
    this.resetCodes.mail(send);
    return pendingOf(send);
  }

  /** Send a reset's code again, the one before it dead, or its note again. */
  async resendReset(challengeId: string): Promise<PendingCode> {
    this.assertResetAvailable();
    const challenge = await this.challenges.waiting(challengeId, 'password_reset');
    const send = await this.dataSource.transaction(async (em) => {
      return this.challenges.resend(em, challenge);
    });
    this.resetCodes.mail(send);
    return pendingOf(send);
  }

  /** Set the password a reset's emailed code allows, while its account still holds the address and may take one; every session it had ends, and the one it signs in with now begins. */
  async completeReset(input: {
    challengeId: string;
    code: string;
    newPassword: string;
    meta: SessionMeta;
  }): Promise<SessionGrant> {
    this.assertResetAvailable();
    await assertNewPassword(input.newPassword, this.breaches);
    const proof = await this.challenges.judge(input.challengeId, 'password_reset', input.code);
    const hashedPassword = await hashPassword(input.newPassword);
    const grant = await this.admission.admitting(async (em) => {
      const spent = await this.challenges.consume(em, proof);
      const holder = spent.userId ? await this.resetHolder(em, spent.email, spent.userId) : null;
      const write = {
        hashedPassword,
        via: 'reset',
        keepSessionId: null,
        secretKey: this.env.secretKey,
      } as const;
      if (
        !holder ||
        holder.follows_provider ||
        !(await writePassword(sqlOver(em), { ...write, userId: holder.id }))
      ) {
        throw codeExpired();
      }
      const user = await em.findOneByOrFail(UserEntity, { id: holder.id });
      return grantSession(
        await this.sessions.create(em, user.id, { method: 'password' }, input.meta),
        user,
        null,
      );
    });
    this.mailChanged(grant.user, 'reset');
    return grant;
  }

  /** Change the signed-in account's password, proven by its current one, or give a first one, after a recent sign-in or re-verification, to an account that does not sign in only through the identity provider; every other session it has ends. */
  async change(
    principal: SessionPrincipal,
    input: { currentPassword?: string; newPassword: string },
  ): Promise<void> {
    if (!this.env.localAuthEnabled) {
      throw new DomainError('This instance signs in through its identity provider.', 404, {
        code: 'local_auth_disabled',
      });
    }
    await assertNewPassword(input.newPassword, this.breaches);
    const { user, sessionId } = principal;
    if (await this.followsProvider(user.id)) {
      throw new DomainError(
        "This account signs in through your organization's identity provider, so it can't have a password here.",
        409,
        { code: 'password_follows_provider' },
      );
    }
    if (input.currentPassword === undefined) {
      if (user.hashedPassword !== null) {
        throw new DomainError("Enter this account's current password to change it.", 400, {
          code: 'current_password_required',
        });
      }
      assertRecentlyVerified(principal);
    } else if (!(await this.failures.check(user.email, input.currentPassword, user))) {
      throw new DomainError(
        "That isn't this account's current password, or password sign-in is paused after too many tries.",
        400,
        { code: 'current_password_invalid' },
      );
    }
    const how: PasswordChange = user.hashedPassword ? 'change' : 'set';
    const hashedPassword = await hashPassword(input.newPassword);
    const written = await this.dataSource.transaction(async (em) => {
      return writePassword(sqlOver(em), {
        userId: user.id,
        hashedPassword,
        via: how,
        keepSessionId: sessionId,
        secretKey: this.env.secretKey,
      });
    });
    if (!written) throw sessionEnded();
    this.mailChanged(user, how);
  }

  private assertResetAvailable(): void {
    if (!this.resetCodes.available) {
      throw new DomainError(
        "This instance can't email a reset code. Ask an owner of this Sarati to set a new password for you.",
        404,
        { code: 'password_reset_unavailable' },
      );
    }
  }

  private get providerIssuer(): string | null {
    return this.env.signInProviders.find((provider) => provider.id === 'oidc')?.issuerKey ?? null;
  }

  private async followsProvider(userId: string): Promise<boolean> {
    const [account] = await rawQuery<{ follows: boolean }>(
      this.dataSource.manager,
      `SELECT ${followsProviderSql('u', '$2')} AS follows FROM users u WHERE u.id = $1`,
      [userId, this.providerIssuer],
    );
    return account?.follows === true;
  }

  // The live account holding `email` confirmed; once a code names it, that account, its row held until commit.
  private async resetHolder(
    em: EntityManager,
    email: string,
    userId: string | null,
  ): Promise<ResetHolder | null> {
    const params = [email, this.providerIssuer];
    const [holder] = await rawQuery<ResetHolder>(
      em,
      `SELECT u.id, ${followsProviderSql('u', '$2')} AS follows_provider
         FROM users u
        WHERE lower(u.email) = $1 AND u.email_verified AND ${liveAccountSql('u')}
          ${userId ? 'AND u.id = $3 FOR NO KEY UPDATE OF u' : ''}`,
      userId ? [...params, userId] : params,
    );
    return holder ?? null;
  }

  private mailChanged(user: { id: string; email: string }, how: PasswordChange): void {
    const { frontendUrl } = this.env;
    this.dispatcher.dispatch(
      {
        purpose: 'password_changed',
        ref: user.id,
        to: user.email,
        idempotencyKey: `password_changed:${newId()}`,
      },
      () => Promise.resolve(passwordChangedMail({ how, frontendUrl })),
    );
  }
}

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsNull, type DataSource, type EntityManager } from 'typeorm';

import { ACCOUNT_DELETED, liveAccountSql, withFormerEmail } from '../../accounts/deleted-user';
import { DomainError } from '../../common/domain-error';
import type { EnvConfig } from '../../config/env.config';
import { UserEntity } from '../../database/entities/user.entity';
import { now } from '../../database/ids';
import { rawQuery } from '../../database/raw-query';
import { sqlOver } from '../../database/sql-port';
import { MailDispatcher } from '../../mail/mail-dispatcher';
import { Mailer } from '../../mail/mailer';
import { deliverableAddress, heldAddress } from '../../mail/recipient';
import { emailChangeCodeMail, emailChangedMail } from '../../mail/templates/email-change';
import { emitAccountEvent } from '../account-events';
import {
  type ChallengeSend,
  codeExpired,
  EmailChallenges,
  endWaitingCodes,
  type PendingCode,
  pendingOf,
  type WaitingChallenge,
} from '../email-challenges';
import { assertRecentlyVerified } from '../reverification';
import type { SessionMeta } from '../sessions/refresh-cookie';
import type { SessionPrincipal } from '../sessions/session-principal';
import { followsProvider } from '../ways-in';
import { cleanName } from './account-name';
import { AdmissionService } from './admission.service';

interface HeldAccount {
  email: string;
  email_verified: boolean;
  former_emails: string[] | null;
}

const accountDeleted = (): DomainError => new DomainError(ACCOUNT_DELETED, 401, { code: 'account_deleted' });

/** Settings → Profile: the signed-in account's name, and its address, changed only by a code emailed to the new one. */
@Injectable()
export class ProfileService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly admission: AdmissionService,
    private readonly challenges: EmailChallenges,
    private readonly mailer: Mailer,
    private readonly dispatcher: MailDispatcher,
  ) {}

  private get env(): EnvConfig {
    return this.config.get('env', { infer: true });
  }

  /** Name the live account `userId` as sign-up names one; a deleted account is refused, never renamed. */
  async rename(userId: string, raw: string): Promise<{ name: string }> {
    const name = cleanName(raw);
    if (!name) throw new DomainError('Enter a name.', 422, { code: 'name_required' });
    const { affected } = await this.dataSource.manager.update(
      UserEntity,
      { id: userId, deletedAt: IsNull() },
      { name, updatedAt: now() },
    );
    if (!affected) throw accountDeleted();
    return { name };
  }

  /** Email a code to `rawEmail` that moves the caller's account there, answered alike whether or not another account holds it; the address must pass the rules a password sign-up's would, and the caller must have signed in or confirmed it's them recently. */
  async requestChange(
    principal: SessionPrincipal,
    rawEmail: string,
    meta: SessionMeta,
  ): Promise<PendingCode> {
    this.assertAvailable();
    const email = deliverableAddress(rawEmail);
    this.admission.assertOpenAddress(email);
    const { user } = principal;
    if (email === heldAddress(user.email)) {
      throw new DomainError('That is already the email this account signs in with.', 422, {
        code: 'email_unchanged',
      });
    }
    if (await followsProvider(this.dataSource.manager, this.env, user.id)) {
      throw new DomainError(
        "This account signs in through your organization's identity provider, which sets its email at each sign-in. Change it there.",
        409,
        { code: 'email_follows_provider' },
      );
    }
    assertRecentlyVerified(principal);
    const send = await this.admission.admitting(async (em) => {
      await liveAccount(em, user.id);
      return this.challenges.issue(em, {
        purpose: 'email_change',
        email,
        network: meta.network,
        userId: user.id,
        withCode: true,
        inviteToken: null,
        signUp: null,
      });
    });
    this.mailCode(send);
    return pendingOf(send);
  }

  /** Email the caller's change's code again, the one before it dead. */
  async resendChange(userId: string, challengeId: string): Promise<PendingCode> {
    this.assertAvailable();
    const challenge = await this.ownChallenge(userId, challengeId);
    const send = await this.admission.admitting(async (em) => {
      await liveAccount(em, userId);
      return this.challenges.resend(em, challenge);
    });
    this.mailCode(send);
    return pendingOf(send);
  }

  /** Move the caller's live account to the address its code proves, unless another account holds it meanwhile, ending every reset and other change code it has waiting; the old address, if it was confirmed, keeps a place in `former_emails` until a deletion scrubs it, and is told where the account went. */
  async verifyChange(userId: string, challengeId: string, code: string): Promise<{ email: string }> {
    this.assertAvailable();
    await this.ownChallenge(userId, challengeId);
    const proof = await this.challenges.judge(challengeId, 'email_change', code);
    const moved = await this.admission.admitting(async (em) => {
      const spent = await this.challenges.consume(em, proof);
      const account = await liveAccount(em, userId);
      if (await this.admission.holds(em, spent.email, userId)) {
        throw new DomainError('Another account already uses that email.', 409, { code: 'email_taken' });
      }
      const { affected } = await em.update(
        UserEntity,
        { id: userId, deletedAt: IsNull() },
        {
          email: spent.email,
          emailVerified: true,
          formerEmails: withFormerEmail(account.former_emails, {
            email: account.email,
            confirmed: account.email_verified,
          }),
          updatedAt: now(),
        },
      );
      if (!affected) throw accountDeleted();
      const sql = sqlOver(em);
      await endWaitingCodes(sql, userId, ['password_reset', 'email_change']);
      await emitAccountEvent(sql, userId, 'user.email_changed', { source: 'change' });
      return { from: account, to: spent.email };
    });
    if (moved.from.email_verified) this.mailChanged(proof.id, moved.from.email, moved.to);
    return { email: moved.to };
  }

  private assertAvailable(): void {
    if (!this.mailer.delivers) {
      throw new DomainError(
        "This Sarati can't send email, so it can't confirm a new address. Ask whoever runs it to set up email.",
        404,
        { code: 'email_change_unavailable' },
      );
    }
  }

  // Another account's challenge is answered as an unknown one, spending none of its guesses.
  private async ownChallenge(userId: string, challengeId: string): Promise<WaitingChallenge> {
    const challenge = await this.challenges.waiting(challengeId, 'email_change');
    if (challenge.userId !== userId) throw codeExpired();
    return challenge;
  }

  private mailCode(send: ChallengeSend): void {
    const code = send.code;
    if (code === null) return;
    const { frontendUrl } = this.env;
    this.dispatcher.dispatch(
      {
        purpose: 'email_change_code',
        ref: send.id,
        to: send.email,
        idempotencyKey: `email_change_code:${send.id}:${send.sendNumber}`,
      },
      () => Promise.resolve(emailChangeCodeMail({ code, validForS: send.expiresInS, frontendUrl })),
    );
  }

  private mailChanged(challengeId: string, from: string, to: string): void {
    const { frontendUrl } = this.env;
    this.dispatcher.dispatch(
      {
        purpose: 'email_changed',
        ref: challengeId,
        to: from,
        idempotencyKey: `email_changed:${challengeId}`,
      },
      () => Promise.resolve(emailChangedMail({ newAddress: to, frontendUrl })),
    );
  }
}

// Under the admission lock a deletion's mark takes first, so a change and a mark take turns.
async function liveAccount(em: EntityManager, userId: string): Promise<HeldAccount> {
  const [account] = await rawQuery<HeldAccount>(
    em,
    `SELECT u.email, u.email_verified, u.former_emails FROM users u
      WHERE u.id = $1 AND ${liveAccountSql('u')} FOR NO KEY UPDATE`,
    [userId],
  );
  if (!account) throw accountDeleted();
  return account;
}

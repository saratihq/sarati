import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { liveAccountSql } from '../../accounts/deleted-user';
import { DomainError } from '../../common/domain-error';
import type { EnvConfig } from '../../config/env.config';
import type { UserEntity } from '../../database/entities/user.entity';
import { rawQuery } from '../../database/raw-query';
import { sqlOver } from '../../database/sql-port';
import { MailDispatcher } from '../../mail/mail-dispatcher';
import { MailPaused, pauseDetails } from '../../mail/mail-pause';
import { Mailer } from '../../mail/mailer';
import { takesMail } from '../../mail/recipient';
import { passwordResetCodeMail, resetUseProviderMail } from '../../mail/templates/password';
import { markPasswordChecked } from '../credentials';
import { type ChallengeSend, EmailChallenges, type PendingCode, pendingOf } from '../email-challenges';
import type { SessionMeta } from '../sessions/refresh-cookie';
import { AdmissionService } from './admission.service';
import { PasswordBreaches } from './password-breaches';

/** Who a reset is for: the account, and whether it is sent a code or, signing in only through the identity provider, a note saying so. */
export interface ResetFor {
  userId: string;
  withCode: boolean;
}

/** Reset codes and their emails, for a reset asked for and for a sign-in whose password turns out breached. */
@Injectable()
export class ResetCodes {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly admission: AdmissionService,
    private readonly challenges: EmailChallenges,
    private readonly breaches: PasswordBreaches,
    private readonly mailer: Mailer,
    private readonly dispatcher: MailDispatcher,
  ) {}

  /** Whether a forgotten password can be reset here: passwords are on and the instance sends mail. */
  get available(): boolean {
    return this.config.get('env', { infer: true }).localAuthEnabled && this.mailer.delivers;
  }

  /** Start a reset challenge for `email` in the caller's transaction, asked for by the request `meta` describes, for `holder`, or for nobody when the address has no account. */
  issue(
    em: EntityManager,
    email: string,
    meta: SessionMeta,
    holder: ResetFor | null,
  ): Promise<ChallengeSend> {
    return this.challenges.issue(em, {
      purpose: 'password_reset',
      email,
      network: meta.network,
      userId: holder?.userId ?? null,
      withCode: holder?.withCode ?? false,
      inviteToken: null,
      signUp: null,
    });
  }

  /** Email what `send` owes once its transaction has committed: its code, or the note for an account that signs in only through the identity provider; nothing to an address with no account or one that gets no mail. */
  mail(send: ChallengeSend): void {
    if (send.userId === null || !takesMail(send.email)) return;
    const { frontendUrl } = this.config.get('env', { infer: true });
    const code = send.code;
    const purpose = code === null ? 'reset_use_provider' : 'password_reset_code';
    this.dispatcher.dispatch(
      { purpose, ref: send.id, to: send.email, idempotencyKey: `${purpose}:${send.id}:${send.sendNumber}` },
      () =>
        Promise.resolve(
          code === null
            ? resetUseProviderMail(frontendUrl)
            : passwordResetCodeMail({ code, validForS: send.expiresInS, frontendUrl }),
        ),
    );
  }

  /** Check the password a sign-in just proved against the breached list: noted when it is on none; otherwise the sign-in is refused with `password_breached`, carrying a reset challenge whose code is in the account's mail where the instance sends it and the account holds its address confirmed — the one still working that this network began, or a new one — or, when no more codes can be sent yet or mail is paused, how long until one can and, for a pause, its code as `mail_paused`; once the account was deleted or its password changed meanwhile, nothing is issued and the sign-in opens no session. */
  async recheckAtSignIn(user: UserEntity, password: string, meta: SessionMeta): Promise<void> {
    if (user.hashedPassword === null) return;
    if (!(await this.breaches.includes(password))) {
      await markPasswordChecked(sqlOver(this.dataSource.manager), user.id, user.hashedPassword);
      return;
    }
    if (!this.available || !takesMail(user.email) || !user.emailVerified) {
      throw breachedAtSignIn('Ask an owner of this Sarati to set a new one for you.', {});
    }
    const live = await this.challenges.liveCode(user.id, 'password_reset', meta.network);
    if (live) throw breachedAtSignIn('Enter the code we emailed you to choose a new one.', live);
    const send = await this.admission
      .admitting(async (em) => {
        if (!(await stillHolds(em, user))) return null;
        return this.issue(em, user.email, meta, { userId: user.id, withCode: true });
      })
      .catch((err: unknown) => {
        if (err instanceof MailPaused) {
          const { code, retry_after_s } = pauseDetails(err.pause);
          throw breachedAtSignIn("A code can't be emailed to you right now, so try again later.", {
            retry_after_s,
            mail_paused: code,
          });
        }
        const wait = budgetWaitOf(err);
        if (wait === null) throw err;
        throw breachedAtSignIn('No more codes can be sent to you for now, so try again later.', {
          retry_after_s: wait,
        });
      });
    if (!send) return;
    this.mail(send);
    throw breachedAtSignIn('Enter the code we just emailed you to choose a new one.', pendingOf(send));
  }
}

// Asked under `7302`, which a deletion mark and every password write take first.
async function stillHolds(em: EntityManager, user: UserEntity): Promise<boolean> {
  const rows = await rawQuery(
    em,
    `SELECT 1 FROM users u WHERE u.id = $1 AND u.hashed_password = $2 AND ${liveAccountSql('u')}`,
    [user.id, user.hashedPassword],
  );
  return rows.length > 0;
}

function breachedAtSignIn(
  then: string,
  details: PendingCode | { retry_after_s?: number; mail_paused?: string },
): DomainError {
  return new DomainError(
    `That password appears in known data breaches, so it can no longer sign in. ${then}`,
    403,
    { code: 'password_breached', ...details },
  );
}

function budgetWaitOf(err: unknown): number | null {
  const details = err instanceof DomainError ? err.details : undefined;
  return details?.code === 'too_many_codes' && typeof details.retry_after_s === 'number'
    ? details.retry_after_s
    : null;
}

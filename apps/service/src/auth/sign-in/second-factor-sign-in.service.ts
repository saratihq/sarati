import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { ACCOUNT_DELETED } from '../../accounts/deleted-user';
import { EncryptionService } from '../../common/crypto/encryption.service';
import { DomainError } from '../../common/domain-error';
import { UserEntity } from '../../database/entities/user.entity';
import { sqlOver } from '../../database/sql-port';
import { AdmissionService } from '../local/admission.service';
import { grantSession, type SessionGrant } from '../local/local-auth.service';
import { SignInFailures } from '../local/sign-in-failures';
import { type Carried, SessionStore } from '../sessions/session-store';
import {
  factorReadiness,
  proveSecondFactor,
  type SecondFactor,
  type SecretSeal,
} from '../two-step/second-factors';
import { secretSealOf } from '../two-step/secret-seal';
import {
  authenticatorUnreadable,
  refusedProof,
  secondFactorExpired,
  twoStepPaused,
} from '../two-step/two-step-errors';
import { SignInService } from './sign-in.service';

/** The second step of a sign-in to an account with two-step on: its code, counted against the step and the account before it is judged, makes the step its session (constitution row 33). */
@Injectable()
export class SecondFactorSignIn {
  private readonly seal: SecretSeal;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    encryption: EncryptionService,
    private readonly failures: SignInFailures,
    private readonly sessions: SessionStore,
    private readonly admission: AdmissionService,
    private readonly signIn: SignInService,
  ) {
    this.seal = secretSealOf(encryption);
  }

  /** Finish the sign-in waiting at the step `token` names with `factor`: its session, with what the sign-in carried done beside it. */
  async complete(token: string, factor: SecondFactor): Promise<SessionGrant> {
    const attempt = await this.sessions.takeStepAttempt(token);
    if (!attempt) throw secondFactorExpired();
    const ready = await factorReadiness(sqlOver(this.dataSource.manager), attempt.userId, factor, this.seal);
    if (ready === 'off') throw secondFactorExpired();
    if (ready === 'unreadable') throw authenticatorUnreadable();
    const turn = await this.failures.takeSecondFactorTurn(attempt.userId);
    if ('pausedForS' in turn) throw twoStepPaused(turn.pausedForS);
    const codesLeft = Math.min(attempt.attemptsLeft, turn.codesLeft);
    const promote = (em: EntityManager) =>
      this.sessions.promote(
        em,
        token,
        attempt,
        'totp' in factor ? 'totp' : 'backup_code',
        async (judging) => {
          const proof = await proveSecondFactor(sqlOver(judging), turn, factor, this.seal);
          if (proof === 'off') throw secondFactorExpired();
          if (proof === 'wrong') this.failures.secondFactorWrong(turn);
          if (proof !== 'proven') throw refusedProof(proof, turn, codesLeft);
        },
        (begun, carried) => this.carryOut(begun, carried),
      );
    // Under the admission lock a disconnect and every confirmation take first, so an address moves, and an invite is judged, with the session or not at all (constitution row 30).
    const promoted =
      attempt.movesAddress || attempt.carriesInvite
        ? await this.admission.admitting(promote)
        : await this.dataSource.transaction((em) => {
            return promote(em);
          });
    if (promoted === 'account_deleted') {
      throw new DomainError(ACCOUNT_DELETED, 401, { code: 'account_deleted' });
    }
    if (promoted === 'step_ended') throw secondFactorExpired();
    return grantSession(promoted.session, promoted.alongside.user, promoted.alongside.joined);
  }

  private async carryOut(
    em: EntityManager,
    carried: Carried,
  ): Promise<{ user: UserEntity; joined: { org_id: string } | null }> {
    if (carried.via.method === 'oidc') {
      return this.signIn.signedIn(em, { ...carried, issuer: carried.via.idp });
    }
    return { user: await em.findOneByOrFail(UserEntity, { id: carried.userId }), joined: null };
  }
}

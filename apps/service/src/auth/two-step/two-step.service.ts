import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { ACCOUNT_DELETED } from '../../accounts/deleted-user';
import { EncryptionService } from '../../common/crypto/encryption.service';
import { DomainError } from '../../common/domain-error';
import type { EnvConfig } from '../../config/env.config';
import { newId } from '../../database/ids';
import { sqlOver } from '../../database/sql-port';
import { MailDispatcher } from '../../mail/mail-dispatcher';
import type { MailPurpose } from '../../mail/mailer';
import type { MailContent } from '../../mail/templates/letter';
import {
  backupCodesRegeneratedMail,
  twoStepDisabledMail,
  twoStepEnabledMail,
} from '../../mail/templates/two-step';
import { type SecondFactorTurn, SignInFailures } from '../local/sign-in-failures';
import { assertRecentlyVerified } from '../reverification';
import type { IssuedSession } from '../sessions/issued-session';
import { sessionEnded, type SessionPrincipal } from '../sessions/session-principal';
import { SessionStore } from '../sessions/session-store';
import {
  confirmTwoStep,
  factorReadiness,
  type Proof,
  proveSecondFactor,
  regenerateBackupCodes,
  type SecondFactor,
  type SecretSeal,
  startTwoStep,
  type Unwritten,
  turnOffTwoStep,
  twoStepStatus,
} from './second-factors';
import { secretSealOf } from './secret-seal';
import {
  authenticatorUnreadable,
  codeWrong,
  refusedProof,
  reverifyOneMethod,
  twoStepAlreadyOn,
  twoStepOff,
  twoStepUnavailable,
} from './two-step-errors';
import { otpauthUri } from './totp';

function unwritten(why: Unwritten): DomainError {
  return why === 'account_deleted'
    ? new DomainError(ACCOUNT_DELETED, 401, { code: 'account_deleted' })
    : sessionEnded();
}

/** Two-step verification for a signed-in account: turning it on and off, new backup codes, and confirming it's you by a code. */
@Injectable()
export class TwoStepService {
  private readonly seal: SecretSeal;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly encryption: EncryptionService,
    private readonly failures: SignInFailures,
    private readonly sessions: SessionStore,
    private readonly dispatcher: MailDispatcher,
  ) {
    this.seal = secretSealOf(encryption);
  }

  private get openSignup(): boolean {
    return this.config.get('env', { infer: true }).openSignup;
  }

  /** Whether `userId` has two-step on, and how many of its backup codes are unused. */
  status(userId: string): Promise<{ on: boolean; backup_codes_left: number }> {
    return twoStepStatus(sqlOver(this.dataSource.manager), userId);
  }

  /** Begin turning two-step on, once the caller confirmed it's them: a new authenticator secret, and the link an authenticator app reads it from. */
  async start(principal: SessionPrincipal): Promise<{ otpauth_uri: string; secret: string }> {
    assertRecentlyVerified(principal);
    if (!this.encryption.canEncrypt()) throw twoStepUnavailable();
    const started = await this.dataSource.transaction((em) => {
      return startTwoStep(sqlOver(em), principal.user.id, this.seal, this.openSignup);
    });
    if (started === 'already_on') throw twoStepAlreadyOn();
    if (typeof started === 'string') throw unwritten(started);
    const issuer = `Sarati (${new URL(this.config.get('env', { infer: true }).frontendUrl).hostname})`;
    return { otpauth_uri: otpauthUri(started.secret, issuer, started.email), secret: started.secret };
  }

  /** Turn two-step on with the first code of the secret {@link start} gave, once the caller confirmed it's them; its backup codes, shown once, with the caller's session under its new id, every other session ended, and the account emailed. */
  async confirm(
    principal: SessionPrincipal,
    code: string,
  ): Promise<{ backup_codes: string[] } & IssuedSession> {
    assertRecentlyVerified(principal);
    const confirmed = await this.dataSource.transaction((em) => {
      return confirmTwoStep(sqlOver(em), {
        userId: principal.user.id,
        code,
        keepSessionId: principal.sessionId,
        seal: this.seal,
        secretKey: this.config.get('env', { infer: true }).secretKey,
        openSignup: this.openSignup,
      });
    });
    if (typeof confirmed !== 'string') {
      this.notify(confirmed.mailTo, principal.user.id, 'two_step_enabled', twoStepEnabledMail);
      return { backup_codes: confirmed.done.backupCodes, ...confirmed.done.kept };
    }
    if (confirmed === 'already_on') throw twoStepAlreadyOn();
    if (confirmed === 'off') throw twoStepOff();
    if (confirmed === 'unreadable') throw authenticatorUnreadable();
    if (confirmed === 'wrong') throw codeWrong(null);
    throw unwritten(confirmed);
  }

  /** New backup codes, the old ones dead, once `factor` proves the account; shown once, and the account emailed. */
  async regenerate(principal: SessionPrincipal, factor: SecondFactor): Promise<{ backup_codes: string[] }> {
    const turn = await this.turnFor(principal, factor);
    const regenerated = await this.dataSource.transaction((em) => {
      return regenerateBackupCodes(sqlOver(em), turn, factor, this.seal, this.openSignup);
    });
    if (typeof regenerated !== 'string') {
      this.notify(
        regenerated.mailTo,
        principal.user.id,
        'backup_codes_regenerated',
        backupCodesRegeneratedMail,
      );
      return { backup_codes: regenerated.done };
    }
    if (regenerated === 'account_deleted' || regenerated === 'session_ended') throw unwritten(regenerated);
    throw await this.refused(turn, regenerated);
  }

  /** Turn two-step off once `factor` proves the account, and email it; with no factor, discard a set-up begun and not yet confirmed. */
  async turnOff(principal: SessionPrincipal, factor: SecondFactor | null): Promise<void> {
    const userId = principal.user.id;
    const turn = factor && (await this.turnFor(principal, factor));
    const turned = await this.dataSource.transaction((em) => {
      return turnOffTwoStep(
        sqlOver(em),
        userId,
        this.seal,
        turn && factor && { turn, factor },
        this.config.get('env', { infer: true }),
      );
    });
    if (turned === 'set_up_discarded') return;
    if (typeof turned !== 'string') {
      this.notify(turned.mailTo, userId, 'two_step_disabled', (frontendUrl) =>
        twoStepDisabledMail({ by: 'user', frontendUrl }),
      );
      return;
    }
    if (turned === 'needs_factor') throw reverifyOneMethod();
    if (turned === 'account_deleted' || turned === 'session_ended') throw unwritten(turned);
    if (turned === 'off' || !turn) throw twoStepOff();
    throw await this.refused(turn, turned);
  }

  /** Confirm the caller is still the holder of its session by `factor`, stamping it as just verified. */
  async reverify(principal: SessionPrincipal, factor: SecondFactor): Promise<IssuedSession> {
    const turn = await this.turnFor(principal, factor);
    const confirmed = await this.dataSource.transaction(async (em) => {
      const proof = await proveSecondFactor(sqlOver(em), turn, factor, this.seal);
      if (proof !== 'proven') return proof;
      const stamped = await this.sessions.stamp(principal.user.id, principal.sessionId, 'second_factor', em);
      if (!stamped) throw sessionEnded();
      return stamped;
    });
    if (typeof confirmed === 'string') throw await this.refused(turn, confirmed);
    return confirmed;
  }

  private async refused(turn: SecondFactorTurn, proof: Exclude<Proof, 'proven'>): Promise<DomainError> {
    if (proof === 'wrong') await this.failures.sessionCodeWrong(turn);
    return refusedProof(proof, turn);
  }

  // Sent once the change commits, never under the admission lock, and only to an address that is the account's own.
  private notify(
    mailTo: string | null,
    userId: string,
    purpose: Extract<MailPurpose, 'two_step_enabled' | 'two_step_disabled' | 'backup_codes_regenerated'>,
    compose: (frontendUrl: string) => MailContent,
  ): void {
    if (!mailTo) return;
    const { frontendUrl } = this.config.get('env', { infer: true });
    this.dispatcher.dispatch(
      { purpose, ref: userId, to: mailTo, idempotencyKey: `${purpose}:${newId()}` },
      () => Promise.resolve(compose(frontendUrl)),
    );
  }

  // Asked before the code is counted, so a code that could never be judged costs no turn.
  private async turnFor(principal: SessionPrincipal, factor: SecondFactor): Promise<SecondFactorTurn> {
    const ready = await factorReadiness(
      sqlOver(this.dataSource.manager),
      principal.user.id,
      factor,
      this.seal,
    );
    if (ready === 'off') throw twoStepOff();
    if (ready === 'unreadable') throw authenticatorUnreadable();
    return this.failures.takeSessionCodeTurn(principal);
  }
}

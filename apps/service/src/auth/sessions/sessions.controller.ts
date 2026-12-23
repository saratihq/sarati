import { Body, Controller, HttpCode, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';
import type { DataSource } from 'typeorm';

import { DomainError } from '../../common/domain-error';
import { AnswerShownOnce } from '../../common/idempotency.interceptor';
import type { EnvConfig } from '../../config/env.config';
import { sqlOver } from '../../database/sql-port';
import { AuthGuard } from '../auth.guard';
import { MAX_PASSWORD_LENGTH } from '../local/password';
import { SignInFailures } from '../local/sign-in-failures';
import { LimitPerAddressToo } from '../request-limits';
import { SessionOnly } from '../scope.decorator';
import { factorOf, SecondFactorDto } from '../two-step/second-factor-input';
import { isEnrolled } from '../two-step/second-factors';
import { reverifyOneMethod, reverifyWithSecondFactor } from '../two-step/two-step-errors';
import { TwoStepService } from '../two-step/two-step.service';
import type { IssuedSession } from './issued-session';
import { SessionCookieInterceptor } from './refresh-cookie';
import { sessionEnded, sessionPrincipal } from './session-principal';
import { SessionStore } from './session-store';

class ReverifyDto extends SecondFactorDto {
  @IsOptional()
  @IsString()
  @MaxLength(MAX_PASSWORD_LENGTH)
  password?: string;
}

/** A session confirming it is still its holder. */
@Controller('api/auth/session')
@UseGuards(AuthGuard)
@SessionOnly()
@UseInterceptors(SessionCookieInterceptor)
export class SessionsController {
  constructor(
    private readonly sessions: SessionStore,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly failures: SignInFailures,
    private readonly twoStep: TwoStepService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  // It checks a password or a code, and guessing only pays if you can guess often.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @LimitPerAddressToo()
  @HttpCode(200)
  @AnswerShownOnce()
  @Post('reverify')
  async reverify(@Req() req: Request, @Body() body: ReverifyDto): Promise<IssuedSession> {
    const principal = sessionPrincipal(req);
    const given = [body.password, body.totp, body.backup_code].filter((way) => way !== undefined);
    if (given.length !== 1) throw reverifyOneMethod();
    const factor = factorOf(body);
    if (factor) return this.twoStep.reverify(principal, factor);
    const enrolled = () => isEnrolled(sqlOver(this.dataSource.manager), principal.user.id);
    if (await enrolled()) throw reverifyWithSecondFactor();
    if (!this.config.get('env', { infer: true }).localAuthEnabled || !principal.user.hashedPassword) {
      throw new DomainError('This account confirms it is you through single sign-on.', 409, {
        code: 'password_unavailable',
      });
    }
    if (!(await this.failures.checkAccount(principal.user, body.password!))) {
      throw new DomainError(
        'That password does not match this account, or password sign-in is paused after too many tries.',
        401,
        {
          code: 'invalid_credentials',
        },
      );
    }
    const stamped = await this.sessions.stamp(principal.user.id, principal.sessionId, 'password');
    if (stamped) return stamped;
    throw (await enrolled()) ? reverifyWithSecondFactor() : sessionEnded();
  }
}

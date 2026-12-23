import { Body, Controller, Delete, HttpCode, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';

import { AnswerShownOnce } from '../../common/idempotency.interceptor';
import { AuthGuard } from '../auth.guard';
import { SessionOnly } from '../scope.decorator';
import type { IssuedSession } from '../sessions/issued-session';
import { SessionCookieInterceptor } from '../sessions/refresh-cookie';
import { sessionPrincipal } from '../sessions/session-principal';
import { factorOf, SecondFactorDto } from './second-factor-input';
import { reverifyOneMethod } from './two-step-errors';
import { TwoStepService } from './two-step.service';

class TotpCodeDto {
  @IsString()
  @MaxLength(64)
  code!: string;
}

/** Settings → Security → Two-step verification: an authenticator app and backup codes for the caller's account. */
@Controller('api/account/two-step')
@UseGuards(AuthGuard)
@SessionOnly()
@UseInterceptors(SessionCookieInterceptor)
export class TwoStepController {
  constructor(private readonly twoStep: TwoStepService) {}

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @AnswerShownOnce()
  @Post('totp')
  start(@Req() req: Request): Promise<{ otpauth_uri: string; secret: string }> {
    return this.twoStep.start(sessionPrincipal(req));
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @AnswerShownOnce()
  @Post('totp/confirm')
  confirm(
    @Req() req: Request,
    @Body() body: TotpCodeDto,
  ): Promise<{ backup_codes: string[] } & IssuedSession> {
    return this.twoStep.confirm(sessionPrincipal(req), body.code);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @AnswerShownOnce()
  @Post('backup-codes')
  regenerate(@Req() req: Request, @Body() body: SecondFactorDto): Promise<{ backup_codes: string[] }> {
    const factor = factorOf(body);
    if (!factor) throw reverifyOneMethod();
    return this.twoStep.regenerate(sessionPrincipal(req), factor);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(204)
  @Delete()
  async turnOff(@Req() req: Request, @Body() body: SecondFactorDto): Promise<void> {
    if (body.totp !== undefined && body.backup_code !== undefined) throw reverifyOneMethod();
    await this.twoStep.turnOff(sessionPrincipal(req), factorOf(body));
  }
}

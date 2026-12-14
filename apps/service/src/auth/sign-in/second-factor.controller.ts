import { Body, Controller, HttpCode, Post, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';

import type { SessionGrant } from '../local/local-auth.service';
import { SessionCookieInterceptor } from '../sessions/refresh-cookie';
import { factorOf, SecondFactorDto } from '../two-step/second-factor-input';
import { reverifyOneMethod } from '../two-step/two-step-errors';
import { SecondFactorSignIn } from './second-factor-sign-in.service';

class SecondFactorSignInDto extends SecondFactorDto {
  @IsString()
  @MaxLength(128)
  second_factor_token!: string;
}

/** A sign-in's second step, for an account with two-step on. Unauthenticated by necessity — the step's token is how its sign-in gets a session — so it is rate-limited. */
@Controller('api/auth/session')
@UseInterceptors(SessionCookieInterceptor)
export class SecondFactorController {
  constructor(private readonly secondFactor: SecondFactorSignIn) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('second-factor')
  complete(@Body() body: SecondFactorSignInDto): Promise<SessionGrant> {
    const factor = factorOf(body);
    if (!factor) throw reverifyOneMethod();
    return this.secondFactor.complete(body.second_factor_token, factor);
  }
}

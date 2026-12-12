import { Body, Controller, HttpCode, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';

import { DomainError } from '../../common/domain-error';
import type { EnvConfig } from '../../config/env.config';
import { AuthGuard } from '../auth.guard';
import { verifyPassword } from '../local/password';
import { SessionOnly } from '../scope.decorator';
import { SessionCookieInterceptor } from './refresh-cookie';
import { sessionEnded, sessionPrincipal } from './session-principal';
import { type IssuedSession, SessionStore } from './session-store';

class ReverifyDto {
  @IsString()
  @MaxLength(200)
  password!: string;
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
  ) {}

  // It checks a password, and guessing only pays if you can guess often.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('reverify')
  async reverify(@Req() req: Request, @Body() body: ReverifyDto): Promise<IssuedSession> {
    const principal = sessionPrincipal(req);
    const hash = principal.user.hashedPassword;
    if (!this.config.get('env', { infer: true }).localAuthEnabled || !hash) {
      throw new DomainError('This account confirms it is you through single sign-on.', 409, {
        code: 'password_unavailable',
      });
    }
    if (!(await verifyPassword(body.password, hash))) {
      throw new DomainError('That password does not match this account.', 401, {
        code: 'invalid_credentials',
      });
    }
    const stamped = await this.sessions.stamp(principal.user.id, principal.sessionId);
    if (!stamped) throw sessionEnded();
    return stamped;
  }
}

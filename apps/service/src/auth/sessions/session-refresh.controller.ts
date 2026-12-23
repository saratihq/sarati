import { Controller, HttpCode, Post, Req, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { DomainError } from '../../common/domain-error';
import type { EnvConfig } from '../../config/env.config';
import { SessionOnly } from '../scope.decorator';
import type { AccessGrant, IssuedSession } from './issued-session';
import {
  clearedRefreshCookieHeader,
  fromThisSite,
  parseRefreshCookie,
  SessionCookieInterceptor,
  sessionMetaOf,
  siteRefreshCookie,
} from './refresh-cookie';
import { sessionEnded, sessionPrincipal } from './session-principal';
import { SessionStore } from './session-store';
import { SignOutGuard } from './sign-out.guard';

/** The doors the refresh cookie alone opens: a fresh access token for the session it names, and signing that session out. */
@Controller('api/auth/session')
@UseInterceptors(SessionCookieInterceptor)
export class SessionRefreshController {
  constructor(
    private readonly sessions: SessionStore,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(200)
  @Post('refresh')
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessGrant | IssuedSession> {
    const env = this.config.get('env', { infer: true });
    if (!fromThisSite(req, env)) {
      throw new DomainError('A session is refreshed only from this site.', 403, { code: 'origin_refused' });
    }
    const cookie = parseRefreshCookie(req.headers.cookie);
    const outcome = cookie
      ? await this.sessions.refresh(cookie, sessionMetaOf(req))
      : { ended: true as const, unknown: false };
    if (outcome.ended) {
      // One for an id given up may race the answer that set its successor, which clearing would wipe.
      if (!outcome.unknown) res.setHeader('Set-Cookie', clearedRefreshCookieHeader(env));
      throw sessionEnded();
    }
    return outcome.grant;
  }

  @UseGuards(SignOutGuard)
  @SessionOnly()
  @HttpCode(204)
  @Post('sign-out')
  async signOut(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const env = this.config.get('env', { infer: true });
    const cookie = siteRefreshCookie(req, env);
    if (cookie) {
      await this.sessions.signOut(cookie);
    } else {
      const principal = sessionPrincipal(req);
      await this.sessions.revoke(principal.user.id, principal.sessionId, 'signed_out');
    }
    res.setHeader('Set-Cookie', clearedRefreshCookieHeader(env));
  }
}

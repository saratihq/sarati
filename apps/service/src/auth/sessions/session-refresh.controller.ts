import { Controller, HttpCode, Post, Req, Res, UseInterceptors } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { DomainError } from '../../common/domain-error';
import type { EnvConfig } from '../../config/env.config';
import {
  clearedRefreshCookieHeader,
  parseRefreshCookie,
  SessionCookieInterceptor,
  sessionMetaOf,
} from './refresh-cookie';
import { sessionEnded } from './session-principal';
import { type AccessGrant, type IssuedSession, SessionStore } from './session-store';

/** A fresh access token for the session the refresh cookie names; the cookie alone authenticates it. */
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
      : { ended: true as const };
    if (outcome.ended) {
      res.setHeader('Set-Cookie', clearedRefreshCookieHeader(env));
      throw sessionEnded();
    }
    return outcome.grant;
  }
}

/** A cookie-authenticated request is answered only when the browser says it comes from this site. */
function fromThisSite(req: Request, env: EnvConfig): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site === 'same-origin' || site === 'same-site') return true;
  const origin = req.headers.origin;
  return origin !== undefined && env.corsOriginList.includes(origin);
}

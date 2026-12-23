import { Body, Controller, Get, HttpCode, Post, Query, Req, Res, UseFilters } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { rateLimitKey } from '../common/rate-limit-key';
import type { EnvConfig } from '../config/env.config';
import type { TokenAnswer } from './agent-grants.service';
import { AuthorizationService } from './authorization.service';
import { OAuthClients, type RegisteredClient } from './oauth-clients.service';
import { OAuthError, OAuthErrorFilter } from './oauth-error';
import { TokenEndpoint } from './token-endpoint.service';
import { TokenRequestLimits } from './token-request-limits';
import { agentSignIn, OAUTH_PREFIX } from './urls';

const FORM = 'application/x-www-form-urlencoded';

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

function assertForm(req: Request): void {
  if (!req.is(FORM)) throw new OAuthError('invalid_request', `The body must be ${FORM}.`);
}

/** Sarati's own authorization server for its MCP endpoint: public, rate-limited, every secret single-use or rotated. */
@Controller(OAUTH_PREFIX)
@UseFilters(OAuthErrorFilter)
export class OAuthController {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly tokens: TokenEndpoint,
    private readonly tokenLimits: TokenRequestLimits,
    private readonly clients: OAuthClients,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('authorize')
  async authorize(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    const location = await this.authorization.start(query);
    noStore(res);
    res.redirect(302, location);
  }

  // TokenRequestLimits counts it: by connected agent, and by address only when refused.
  @SkipThrottle()
  @HttpCode(200)
  @Post('token')
  async token(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<TokenAnswer> {
    noStore(res);
    const { refresh_token: presented } = (req.body ?? {}) as Record<string, unknown>;
    return this.tokenLimits.count(rateLimitKey(req.ip), presented, () => {
      assertForm(req);
      return this.tokens.exchange(req.headers.authorization, req.body);
    });
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(200)
  @Post('revoke')
  async revoke(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    noStore(res);
    assertForm(req);
    await this.tokens.revoke(req.headers.authorization, req.body);
  }

  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @HttpCode(201)
  @Post('register')
  async register(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<RegisteredClient> {
    noStore(res);
    const signIn = agentSignIn(this.config.get('env', { infer: true }));
    if (!signIn.on) throw new OAuthError('temporarily_unavailable', signIn.why, 503);
    return this.clients.register(body);
  }
}

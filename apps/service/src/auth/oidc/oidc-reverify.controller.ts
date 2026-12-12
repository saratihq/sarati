import { Body, Controller, HttpCode, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { AuthGuard } from '../auth.guard';
import { SessionOnly } from '../scope.decorator';
import { SessionCookieInterceptor } from '../sessions/refresh-cookie';
import { sessionPrincipal } from '../sessions/session-principal';
import type { IssuedSession } from '../sessions/session-store';
import { OidcCompleteDto, OidcReverifyStartDto } from './oidc-flow.dto';
import { type FlowStart, OidcSignInService } from './oidc-sign-in.service';

/** Confirming it's you through single sign-on, bound to the session that asks. */
@Controller('api/auth/oidc/reverify')
@UseGuards(AuthGuard)
@SessionOnly()
export class OidcReverifyController {
  constructor(private readonly sso: OidcSignInService) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('start')
  start(@Req() req: Request, @Body() body: OidcReverifyStartDto): Promise<FlowStart> {
    return this.sso.reverifyStart(sessionPrincipal(req), body.binding_hash);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @UseInterceptors(SessionCookieInterceptor)
  @Post('complete')
  complete(@Req() req: Request, @Body() body: OidcCompleteDto): Promise<IssuedSession> {
    return this.sso.reverifyComplete(sessionPrincipal(req), body);
  }
}

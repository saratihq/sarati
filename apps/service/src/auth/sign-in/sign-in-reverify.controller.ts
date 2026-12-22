import { Body, Controller, HttpCode, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { AnswerShownOnce } from '../../common/idempotency.interceptor';
import type { SignInProviderId } from '../../config/sign-in-providers';
import { AuthGuard } from '../auth.guard';
import { SessionOnly } from '../scope.decorator';
import { SessionCookieInterceptor } from '../sessions/refresh-cookie';
import { sessionPrincipal } from '../sessions/session-principal';
import type { IssuedSession } from '../sessions/issued-session';
import { PROVIDER_ROUTES, RouteProvider } from './provider-route';
import { SessionFlowStartDto, SignInCompleteDto } from './sign-in-flow.dto';
import { type FlowStart, SignInService } from './sign-in.service';

/** Confirming it's you through a provider the account is connected to, bound to the session that asks. */
@Controller(PROVIDER_ROUTES)
@UseGuards(AuthGuard)
@SessionOnly()
@UseInterceptors(SessionCookieInterceptor)
export class SignInReverifyController {
  constructor(private readonly signIn: SignInService) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('reverify/start')
  start(
    @RouteProvider() provider: SignInProviderId,
    @Req() req: Request,
    @Body() body: SessionFlowStartDto,
  ): Promise<FlowStart> {
    return this.signIn.reverifyStart(provider, sessionPrincipal(req), body.binding_hash);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @AnswerShownOnce()
  @Post('reverify/complete')
  complete(
    @RouteProvider() provider: SignInProviderId,
    @Req() req: Request,
    @Body() body: SignInCompleteDto,
  ): Promise<IssuedSession> {
    return this.signIn.reverifyComplete(provider, sessionPrincipal(req), body);
  }
}

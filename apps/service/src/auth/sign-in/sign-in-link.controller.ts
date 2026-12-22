import { Body, Controller, Delete, HttpCode, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { AnswerShownOnce } from '../../common/idempotency.interceptor';
import type { SignInProviderId } from '../../config/sign-in-providers';
import { AuthGuard } from '../auth.guard';
import { SessionOnly } from '../scope.decorator';
import type { IssuedSession } from '../sessions/issued-session';
import { SessionCookieInterceptor } from '../sessions/refresh-cookie';
import { sessionPrincipal } from '../sessions/session-principal';
import { PROVIDER_ROUTES, RouteProvider } from './provider-route';
import { SessionFlowStartDto, SignInCompleteDto } from './sign-in-flow.dto';
import { type FlowStart, SignInService } from './sign-in.service';

/** Connecting a provider to the signed-in account, and disconnecting it — a person's own act, never an API key's. */
@Controller(PROVIDER_ROUTES)
@UseGuards(AuthGuard)
@SessionOnly()
export class SignInLinkController {
  constructor(private readonly signIn: SignInService) {}

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('link/start')
  start(
    @RouteProvider() provider: SignInProviderId,
    @Req() req: Request,
    @Body() body: SessionFlowStartDto,
  ): Promise<FlowStart> {
    return this.signIn.linkStart(provider, sessionPrincipal(req), { bindingHash: body.binding_hash });
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post('link/complete')
  complete(
    @RouteProvider() provider: SignInProviderId,
    @Req() req: Request,
    @Body() body: SignInCompleteDto,
  ): Promise<{ connected: true; email: string | null }> {
    return this.signIn.linkComplete(provider, sessionPrincipal(req).user, body);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  /** Answers the caller's session under its new id. */
  @HttpCode(200)
  @AnswerShownOnce()
  @UseInterceptors(SessionCookieInterceptor)
  @Delete('link')
  unlink(@RouteProvider() provider: SignInProviderId, @Req() req: Request): Promise<IssuedSession> {
    return this.signIn.unlink(provider, sessionPrincipal(req));
  }
}

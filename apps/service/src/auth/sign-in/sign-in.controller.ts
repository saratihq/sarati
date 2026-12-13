import { Body, Controller, HttpCode, Post, Req, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import type { SignInProviderId } from '../../config/sign-in-providers';
import type { SessionGrant } from '../local/local-auth.service';
import { SessionCookieInterceptor, sessionMetaOf } from '../sessions/refresh-cookie';
import { PROVIDER_ROUTES, RouteProvider } from './provider-route';
import { SignInAbandonDto, SignInCompleteDto, SignInStartDto } from './sign-in-flow.dto';
import { type FlowStart, SignInService } from './sign-in.service';

/** Each provider's way in. Unauthenticated by necessity — this is how a caller gets a session — so every route is rate-limited. */
@Controller(PROVIDER_ROUTES)
export class SignInController {
  constructor(private readonly signIn: SignInService) {}

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post('start')
  start(
    @RouteProvider() provider: SignInProviderId,
    @Req() req: Request,
    @Body() body: SignInStartDto,
  ): Promise<FlowStart> {
    return this.signIn.start(
      provider,
      {
        bindingHash: body.binding_hash,
        inviteToken: body.invite_token,
        chooseAccount: body.choose_account,
        botToken: body.bot_token,
      },
      sessionMetaOf(req).ip,
    );
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @UseInterceptors(SessionCookieInterceptor)
  @Post('complete')
  complete(
    @RouteProvider() provider: SignInProviderId,
    @Req() req: Request,
    @Body() body: SignInCompleteDto,
  ): Promise<SessionGrant> {
    return this.signIn.complete(provider, body, sessionMetaOf(req));
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(204)
  @Post('abandon')
  abandon(@RouteProvider() provider: SignInProviderId, @Body() body: SignInAbandonDto): Promise<void> {
    return this.signIn.abandon(provider, {
      state: body.state,
      binding: body.binding,
      keep: body.keep_session_id ?? null,
    });
  }
}

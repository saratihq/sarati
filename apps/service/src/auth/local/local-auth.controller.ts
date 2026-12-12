import { Body, Controller, Get, HttpCode, Post, Req, Res, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import type { Request, Response } from 'express';

import { SessionCookieInterceptor, sessionMetaOf } from '../sessions/refresh-cookie';
import {
  LocalAuthService,
  type PendingSignUp,
  type SessionGrant,
  type SignInLinks,
} from './local-auth.service';

class RegisterDto {
  /** Checked by the service, which answers `email_invalid` for an address mail can't be delivered to, however long. */
  @IsString()
  email!: string;

  @IsString()
  @MaxLength(200)
  password!: string;

  // Counted in code points, as Postgres counts it; @MaxLength counts a character and its variation selector as one.
  @IsOptional()
  @IsString()
  @Matches(/^[\s\S]{0,80}$/u, { message: 'name must be at most 80 characters' })
  name?: string;

  /** An org invite's token; required unless this is the instance's very first account. */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  invite_token?: string;
}

class VerifySignUpDto {
  @IsString()
  @MaxLength(64)
  challenge_id!: string;

  /** Six digits; anything else is refused before a guess is spent. */
  @Matches(/^\d{6}$/)
  code!: string;
}

class ResendSignUpDto {
  @IsString()
  @MaxLength(64)
  challenge_id!: string;
}

class LoginDto {
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @IsString()
  @MaxLength(200)
  password!: string;
}

/**
 * Email + password for self-host. Unauthenticated by necessity — these routes are how a
 * caller gets a session in the first place — so each is rate-limited and registration is
 * bootstrap-or-invite only.
 */
@Controller('api/auth/local')
export class LocalAuthController {
  constructor(private readonly local: LocalAuthService) {}

  /** What sign-in this instance offers, so the client knows whether to draw a form, a single sign-on button, or both, which terms to link, and whether it sends mail. */
  @Get('status')
  async status(): Promise<
    { enabled: boolean; awaiting_bootstrap: boolean; oidc: boolean; email_delivery: boolean } & SignInLinks
  > {
    return {
      enabled: this.local.enabled,
      awaiting_bootstrap: await this.local.awaitingBootstrap(),
      oidc: this.local.ssoEnabled,
      email_delivery: this.local.emailDelivery,
      ...this.local.signInLinks,
    };
  }

  /** 201 with a session for the first account, or through an invite while the instance sends no mail; otherwise 202, the sign-up waiting for the code emailed to its address. */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(201)
  @UseInterceptors(SessionCookieInterceptor)
  @Post('register')
  async register(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: RegisterDto,
  ): Promise<SessionGrant | PendingSignUp> {
    const answer = await this.local.register({
      email: body.email,
      password: body.password,
      name: body.name,
      inviteToken: body.invite_token,
      meta: sessionMetaOf(req),
    });
    if ('challenge_id' in answer) res.status(202);
    return answer;
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(201)
  @UseInterceptors(SessionCookieInterceptor)
  @Post('register/verify')
  verify(@Req() req: Request, @Body() body: VerifySignUpDto): Promise<SessionGrant> {
    return this.local.verify({ challengeId: body.challenge_id, code: body.code, meta: sessionMetaOf(req) });
  }

  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @HttpCode(202)
  @Post('register/resend')
  resend(@Body() body: ResendSignUpDto): Promise<PendingSignUp> {
    return this.local.resend(body.challenge_id);
  }

  // Guessing only pays if you can guess often.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @UseInterceptors(SessionCookieInterceptor)
  @Post('login')
  login(@Req() req: Request, @Body() body: LoginDto): Promise<SessionGrant> {
    return this.local.login(body.email, body.password, sessionMetaOf(req));
  }
}

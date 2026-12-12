import { Body, Controller, Get, HttpCode, Post, Req, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';

import { SessionCookieInterceptor, sessionMetaOf } from '../sessions/refresh-cookie';
import { LocalAuthService, type SessionGrant, type SignInLinks } from './local-auth.service';

class RegisterDto {
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @IsString()
  @MaxLength(200)
  password!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  /** An org invite's token; required unless this is the instance's very first account. */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  invite_token?: string;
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
 * caller gets a session in the first place — so both are rate-limited and registration is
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

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(201)
  @UseInterceptors(SessionCookieInterceptor)
  @Post('register')
  register(@Req() req: Request, @Body() body: RegisterDto): Promise<SessionGrant> {
    return this.local.register({
      email: body.email,
      password: body.password,
      name: body.name,
      inviteToken: body.invite_token,
      meta: sessionMetaOf(req),
    });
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

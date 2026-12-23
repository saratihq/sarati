import { Body, Controller, Get, HttpCode, Post, Req, Res, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import type { Request, Response } from 'express';

import type { OpenDoor } from '../../config/env.config';
import type { SignInProviderId } from '../../config/sign-in-providers';
import type { PauseDetails } from '../../mail/mail-pause';
import type { PendingCode } from '../email-challenges';
import { SessionCookieInterceptor, sessionMetaOf } from '../sessions/refresh-cookie';
import { IsAccountName } from './account-name';
import { LocalAuthService, type SignInAnswer, type SignInLinks } from './local-auth.service';
import { MAX_PASSWORD_LENGTH } from './password';
import { PasswordsService } from './passwords.service';
import { ResetCodes } from './reset-codes';

class RegisterDto {
  /** Checked by the service, which answers `email_invalid` for an address mail can't be delivered to, however long. */
  @IsString()
  email!: string;

  /** Checked by the service, which answers `password_too_short`, `password_too_long` or `password_breached`. */
  @IsString()
  password!: string;

  @IsOptional()
  @IsAccountName()
  name?: string;

  /** An org invite's token; required unless this is the instance's very first account or OPEN_SIGNUP admits it. */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  invite_token?: string;

  /** The Turnstile token the sign-in screen's bot check gave, required where TURNSTILE_* is set. */
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  bot_token?: string;
}

/** A body naming an emailed code's challenge. */
export class ChallengeDto {
  @IsString()
  @MaxLength(64)
  challenge_id!: string;
}

/** A body carrying a guess at an emailed code, and its challenge. */
export class CodeDto extends ChallengeDto {
  /** Six digits; anything else is refused before a guess is spent. */
  @Matches(/^\d{6}$/)
  code!: string;
}

class ResetRequestDto {
  /** Checked by the service, which answers `email_invalid` for an address mail can't be delivered to, however long. */
  @IsString()
  email!: string;

  /** The Turnstile token the reset screen's bot check gave, required where TURNSTILE_* is set. */
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  bot_token?: string;
}

class ResetCompleteDto extends CodeDto {
  /** Checked by the service, which answers `password_too_short`, `password_too_long` or `password_breached`. */
  @IsString()
  new_password!: string;
}

class LoginDto {
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @IsString()
  @MaxLength(MAX_PASSWORD_LENGTH)
  password!: string;
}

/**
 * Email + password for self-host. Unauthenticated by necessity — these routes are how a
 * caller gets a session in the first place — so each is rate-limited and registration is
 * bootstrap-or-invite only.
 */
@Controller('api/auth/local')
@UseInterceptors(SessionCookieInterceptor)
export class LocalAuthController {
  constructor(
    private readonly local: LocalAuthService,
    private readonly passwords: PasswordsService,
    private readonly resetCodes: ResetCodes,
  ) {}

  /** What sign-in this instance offers, so the client knows whether to draw a form, which provider buttons, which doors strangers may sign up through and whether only some domains may, which bot check to render, which terms to link, whether it sends mail and whether a forgotten password can be reset; `oidc` repeats whether `providers` holds it, for one release. */
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  @Get('status')
  async status(): Promise<
    {
      enabled: boolean;
      awaiting_bootstrap: boolean;
      oidc: boolean;
      providers: SignInProviderId[];
      open_signup: readonly OpenDoor[];
      open_signup_narrowed: boolean;
      bot_check: { site_key: string } | null;
      email_delivery: boolean;
      password_reset: boolean;
    } & SignInLinks
  > {
    const providers = this.local.providers;
    const siteKey = this.local.botCheckSiteKey;
    return {
      enabled: this.local.enabled,
      awaiting_bootstrap: await this.local.awaitingBootstrap(),
      oidc: providers.includes('oidc'),
      providers,
      open_signup: this.local.openSignupDoors,
      open_signup_narrowed: this.local.openSignupNarrowed,
      bot_check: siteKey ? { site_key: siteKey } : null,
      email_delivery: this.local.emailDelivery,
      password_reset: this.resetCodes.available,
      ...this.local.signInLinks,
    };
  }

  /** Whether this instance's mail is paused, why and for how many seconds, the same for every caller: what a code step asks every few seconds after its send, counted apart from `status` so its asking never uses up the sign-in screen's. */
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Get('email-pause')
  emailPause(): { email_paused: PauseDetails | null } {
    return { email_paused: this.local.emailPaused };
  }

  /** 201 with a session for the first account, or through an invite while the instance sends no mail; otherwise 202, the sign-up waiting for the code emailed to its address. */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(201)
  @Post('register')
  async register(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: RegisterDto,
  ): Promise<SignInAnswer | PendingCode> {
    const answer = await this.local.register({
      email: body.email,
      password: body.password,
      name: body.name,
      inviteToken: body.invite_token,
      botToken: body.bot_token,
      meta: sessionMetaOf(req),
    });
    if ('challenge_id' in answer) res.status(202);
    return answer;
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(201)
  @Post('register/verify')
  verify(@Req() req: Request, @Body() body: CodeDto): Promise<SignInAnswer> {
    return this.local.verify({ challengeId: body.challenge_id, code: body.code, meta: sessionMetaOf(req) });
  }

  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @HttpCode(202)
  @Post('register/resend')
  resend(@Body() body: ChallengeDto): Promise<PendingCode> {
    return this.local.resend(body.challenge_id);
  }

  // Guessing only pays if you can guess often.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('login')
  login(@Req() req: Request, @Body() body: LoginDto): Promise<SignInAnswer> {
    return this.local.login(body.email, body.password, sessionMetaOf(req));
  }

  /** 202 the same for every address: a reset code on its way to an account that may take a password, a note to one that signs in only through the identity provider, nothing to an address with no account. */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(202)
  @Post('password-reset')
  requestReset(@Req() req: Request, @Body() body: ResetRequestDto): Promise<PendingCode> {
    return this.passwords.requestReset(body.email, sessionMetaOf(req), body.bot_token);
  }

  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @HttpCode(202)
  @Post('password-reset/resend')
  resendReset(@Body() body: ChallengeDto): Promise<PendingCode> {
    return this.passwords.resendReset(body.challenge_id);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('password-reset/complete')
  completeReset(@Req() req: Request, @Body() body: ResetCompleteDto): Promise<SignInAnswer> {
    return this.passwords.completeReset({
      challengeId: body.challenge_id,
      code: body.code,
      newPassword: body.new_password,
      meta: sessionMetaOf(req),
    });
  }
}

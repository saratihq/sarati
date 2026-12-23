import { Body, Controller, HttpCode, Patch, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsString } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth.guard';
import type { PendingCode } from '../email-challenges';
import { LimitPerAddressToo } from '../request-limits';
import { SessionOnly } from '../scope.decorator';
import { SessionCookieInterceptor, sessionMetaOf } from '../sessions/refresh-cookie';
import { sessionPrincipal } from '../sessions/session-principal';
import { IsAccountName } from './account-name';
import { ChallengeDto, CodeDto } from './local-auth.controller';
import { ProfileService } from './profile.service';

class ProfileDto {
  @IsAccountName()
  name!: string;
}

class EmailChangeDto {
  /** Checked by the service, which answers `email_invalid` for an address mail can't be delivered to, however long. */
  @IsString()
  new_email!: string;
}

/** Settings → Profile: the signed-in account's name and email; a session only, never an API key. */
@Controller('api/account')
@UseGuards(AuthGuard)
@SessionOnly()
@UseInterceptors(SessionCookieInterceptor)
export class AccountProfileController {
  constructor(private readonly profile: ProfileService) {}

  @HttpCode(200)
  @Patch('profile')
  rename(@Req() req: Request, @Body() body: ProfileDto): Promise<{ name: string }> {
    return this.profile.rename(sessionPrincipal(req).user.id, body.name);
  }

  /** 202 the same for every address, with its code on its way there. */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @LimitPerAddressToo()
  @HttpCode(202)
  @Post('email')
  requestChange(@Req() req: Request, @Body() body: EmailChangeDto): Promise<PendingCode> {
    return this.profile.requestChange(sessionPrincipal(req), body.new_email, sessionMetaOf(req));
  }

  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @LimitPerAddressToo()
  @HttpCode(202)
  @Post('email/resend')
  resendChange(@Req() req: Request, @Body() body: ChallengeDto): Promise<PendingCode> {
    return this.profile.resendChange(sessionPrincipal(req).user.id, body.challenge_id);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('email/verify')
  verifyChange(@Req() req: Request, @Body() body: CodeDto): Promise<{ email: string }> {
    return this.profile.verifyChange(sessionPrincipal(req).user.id, body.challenge_id, body.code);
  }
}

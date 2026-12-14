import { Body, Controller, HttpCode, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength, ValidateIf } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth.guard';
import { SessionOnly } from '../scope.decorator';
import { SessionCookieInterceptor } from '../sessions/refresh-cookie';
import { sessionPrincipal } from '../sessions/session-principal';
import { MAX_PASSWORD_LENGTH } from './password';
import { PasswordsService } from './passwords.service';

class ChangePasswordDto {
  /** The account's current password, required when it has one; an account without one must have signed in or re-verified recently. */
  @ValidateIf((_: ChangePasswordDto, value: unknown) => value !== undefined)
  @IsString()
  @MaxLength(MAX_PASSWORD_LENGTH)
  current_password?: string;

  /** Checked by the service, which answers `password_too_short`, `password_too_long` or `password_breached`. */
  @IsString()
  new_password!: string;
}

/** Settings → Security → Password: change the signed-in account's password, or give it a first one. */
@Controller('api/account/password')
@UseGuards(AuthGuard)
@SessionOnly()
@UseInterceptors(SessionCookieInterceptor)
export class AccountPasswordController {
  constructor(private readonly passwords: PasswordsService) {}

  // It can check a password, and guessing only pays if you can guess often.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(204)
  @Post()
  async change(@Req() req: Request, @Body() body: ChangePasswordDto): Promise<void> {
    await this.passwords.change(sessionPrincipal(req), {
      currentPassword: body.current_password,
      newPassword: body.new_password,
    });
  }
}

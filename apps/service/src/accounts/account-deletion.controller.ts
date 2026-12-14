import { Body, Controller, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { Scope } from '../auth/scope.decorator';
import { AccountDeletionService, type DeletionPreview } from './account-deletion.service';

class DeleteAccountDto {
  @IsString()
  @MaxLength(320)
  confirm_email!: string;
}

/** Settings → Security → Delete account: a signed-in session only, never a key. */
@Controller('api/account')
@UseGuards(AuthGuard)
export class AccountDeletionController {
  constructor(private readonly deletion: AccountDeletionService) {}

  @Scope('key:manage')
  @Get('deletion')
  preview(@Req() req: Request): Promise<DeletionPreview> {
    return this.deletion.preview(requirePrincipal(req));
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Scope('key:manage')
  @HttpCode(202)
  @Post('deletion')
  async request(@Req() req: Request, @Body() body: DeleteAccountDto): Promise<{ status: 'deleting' }> {
    await this.deletion.request(requirePrincipal(req), body.confirm_email);
    return { status: 'deleting' };
  }
}

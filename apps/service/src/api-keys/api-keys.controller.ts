import { Body, Controller, Delete, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { IsArray, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { AnswerShownOnce } from '../common/idempotency.interceptor';
import { requirePrincipal } from '../auth/principal';
import { assertRecentlyVerified } from '../auth/reverification';
import { GRANTABLE_SCOPES } from '../auth/scopes';
import { ApiKeysService, type IssuedKey } from './api-keys.service';
import { Scope } from '../auth/scope.decorator';

class CreateKeyDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  scopes?: string[];
}

/** Programmatic-access keys. */
@Controller('api/api-keys')
@UseGuards(AuthGuard)
export class ApiKeysController {
  constructor(private readonly apiKeys: ApiKeysService) {}

  @Scope('key:manage')
  @Get()
  async list(
    @Req() req: Request,
  ): Promise<{ api_keys: Array<Record<string, unknown>>; grantable_scopes: readonly string[] }> {
    // The picker offers what the server grants, so the two can never drift apart.
    return {
      api_keys: await this.apiKeys.list(requirePrincipal(req).user.id),
      grantable_scopes: GRANTABLE_SCOPES,
    };
  }

  @Scope('key:manage')
  @AnswerShownOnce()
  @Post()
  async create(@Req() req: Request, @Body() body: CreateKeyDto): Promise<IssuedKey> {
    const principal = requirePrincipal(req);
    // A key outlives every session, so a stolen access token must not be enough to mint one.
    assertRecentlyVerified(principal);
    // The plaintext `key` is returned ONCE here and never again.
    return this.apiKeys.issue(principal.user.id, body.name, body.scopes ?? null);
  }

  @Scope('key:manage')
  @Delete(':keyId')
  async revoke(@Req() req: Request, @Param('keyId') keyId: string): Promise<{ status: string }> {
    await this.apiKeys.revoke(requirePrincipal(req).user.id, keyId);
    return { status: 'revoked' };
  }
}

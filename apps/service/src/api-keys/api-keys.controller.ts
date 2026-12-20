import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { IsArray, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { AnswerShownOnce, idempotencyKeyOf } from '../common/idempotency.interceptor';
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

class RevokeMadeByDto {
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  idempotency_key!: string;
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
    const attempt = idempotencyKeyOf(req);
    // A repeat is refused as one before anything else, so it can never read as a refusal that made no key.
    await this.apiKeys.assertNotMadeBy(principal.user.id, attempt);
    // A key outlives every session, so a stolen access token must not be enough to mint one.
    assertRecentlyVerified(principal);
    // The plaintext `key` is returned ONCE here and never again.
    return this.apiKeys.issue(principal.user.id, body.name, body.scopes ?? null, attempt);
  }

  /** Revokes the key a create sent with this `Idempotency-Key` made, at any age, so a key whose answer was lost is revoked and no other. */
  @Scope('key:manage')
  @HttpCode(200)
  @Post('revoke-by-idempotency-key')
  async revokeMadeBy(
    @Req() req: Request,
    @Body() body: RevokeMadeByDto,
  ): Promise<{ status: 'revoked' | 'none' }> {
    return { status: await this.apiKeys.revokeMadeBy(requirePrincipal(req).user.id, body.idempotency_key) };
  }

  @Scope('key:manage')
  @Delete(':keyId')
  async revoke(@Req() req: Request, @Param('keyId') keyId: string): Promise<{ status: string }> {
    await this.apiKeys.revoke(requirePrincipal(req).user.id, keyId);
    return { status: 'revoked' };
  }
}

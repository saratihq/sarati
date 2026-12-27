import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Allow, IsObject, IsOptional, IsString } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal, signedIn } from '../auth/principal';
import { isIdShape } from '../database/ids';
import { type ConnectionUse, EnvironmentsService } from '../environments/environments.service';
import { ConnectionsService, type ConnectionSummary, type ConnectionTestResult } from './connections.service';
import { type KeyReplaced, KeyReplacementService } from './key-replacement.service';
import type { RefusedKey } from './refused-key';
import { planForRunner, type RunAsRefusalReason } from './run-as-account';
import { Scope, SessionOnly } from '../auth/scope.decorator';
import { PlatformKeysService } from '../platform/platform-keys.service';

class RenameConnectionDto {
  @IsOptional()
  @IsString()
  display_name?: string;
}

class CreateConnectionDto {
  /** The app this account is for — the public slug, e.g. `slack`. */
  @IsString()
  provider!: string;

  /** The credential the action's auth seam expects — a token string or an object. */
  @Allow()
  credential!: unknown;

  @IsOptional()
  @IsString()
  display_name?: string;
}

class ReplaceKeyDto {
  /** The new key, in the shape a new connection takes it. */
  @Allow()
  credential!: unknown;

  /** The `confirm` of the 409 that asked whether to go on. */
  @IsOptional()
  @IsString()
  confirmed?: string;
}

class RunAsDto {
  /** The canvas to predict — only its steps' types, names, chosen accounts and models are read. */
  @IsObject()
  workflow_json!: Record<string, unknown>;
}

type RunAsState = 'slot' | 'chosen' | 'only' | RunAsRefusalReason;

/** One step's account on a Default run, as the canvas shows it. */
export interface StepAccountView {
  node_id: string;
  node_name: string;
  app: string;
  state: RunAsState;
  /** The account it runs as; null when it has none. */
  connection_id: string | null;
  /** Your active accounts that can run it, newest first — what a pick offers. */
  accounts: string[];
  /** It runs only on a one-click (managed) account. */
  managed_only: boolean;
  /** What a run would fail with; null when it runs. */
  message: string | null;
  /** Your pasted key whose replacement puts it right; null for a key or an agent. */
  refused_key: RefusedKey | null;
}

/** Managed-integration connections. Secrets are never returned. */
@Controller('api/connections')
@UseGuards(AuthGuard)
export class ConnectionsController {
  constructor(
    private readonly connections: ConnectionsService,
    private readonly environments: EnvironmentsService,
    private readonly platformKeys: PlatformKeysService,
    private readonly keys: KeyReplacementService,
  ) {}

  private userId(req: Request): string {
    return requirePrincipal(req).user.id;
  }

  /** Whether the managed rail is configured — the client keys its connect UI (managed-first vs BYO-only) off this. */
  @Scope('connection:read')
  @Get('capabilities')
  async capabilities(@Req() req: Request): Promise<{ managed_available: boolean }> {
    const principal = requirePrincipal(req);
    const scope = await this.platformKeys.scopeFor(principal.user.id, principal.activeOrgId);
    return { managed_available: await this.connections.managedConfigured(scope) };
  }

  /** Malformed ids can never match a row — 404 before any uuid-typed query 500s. */
  private validId(id: string): string {
    if (!isIdShape(id)) throw new HttpException({ detail: 'Connection not found' }, 404);
    return id;
  }

  @Scope('connection:write')
  @Post()
  create(@Req() req: Request, @Body() body: CreateConnectionDto): Promise<ConnectionSummary> {
    return this.connections.createToken(this.userId(req), {
      provider: body.provider,
      credential: body.credential,
      displayName: body.display_name,
    });
  }

  /** Your personal connections; `?app=` keeps those that serve that app, by the run-as matching rule. */
  @Scope('connection:read')
  @Get()
  list(@Req() req: Request, @Query('app') app?: string): Promise<ConnectionSummary[]> {
    return this.connections.list(this.userId(req), app || undefined);
  }

  /** What each step of a canvas runs as for you on Default — the run-as rule, dry, so the canvas never guesses. */
  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  @Scope('connection:read')
  @Post('run-as')
  @HttpCode(200)
  async runAs(@Req() req: Request, @Body() body: RunAsDto): Promise<{ steps: StepAccountView[] }> {
    const plan = await planForRunner(body.workflow_json, this.userId(req), this.connections);
    const refused = await this.connections.refusedKeysTold(
      signedIn(requirePrincipal(req)),
      plan.map(({ decision }) => (decision.kind === 'refused' && decision.refusedKey) || null),
    );
    const steps = plan.map(
      ({ node_id, node_name, app, managed_only, decision, offered }, i): StepAccountView => ({
        node_id,
        node_name,
        app,
        state: decision.kind === 'refused' ? decision.reason : decision.via,
        connection_id: decision.kind === 'account' ? decision.connectionId : null,
        accounts: offered,
        managed_only,
        message: decision.kind === 'refused' ? decision.message : null,
        refused_key: refused[i] ?? null,
      }),
    );
    return { steps };
  }

  /** The environments whose slots reference this connection; ownership-scoped, so a foreign one is a 404, and a key is told the names in its own workspace only. */
  @Scope('connection:read')
  @Get(':id/references')
  async references(@Req() req: Request, @Param('id') id: string): Promise<ConnectionUse> {
    this.validId(id);
    const ref = await this.connections.managedRef(this.userId(req), id);
    if (!ref) throw new HttpException({ detail: 'Connection not found' }, 404);
    return this.environments.useOf(id, requirePrincipal(req));
  }

  @Scope('connection:write')
  @Patch(':id')
  async rename(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: RenameConnectionDto,
  ): Promise<ConnectionSummary> {
    this.validId(id);
    const trimmed = body.display_name?.trim() ?? '';
    const renamed = await this.connections.rename(id, this.userId(req), trimmed === '' ? null : trimmed);
    if (!renamed) throw new NotFoundException('Connection not found');
    return renamed;
  }

  /** Puts a new pasted key in the place of the old one, which stays where this refuses; only a person may, since what runs goes on as whoever it belongs to; throttled because each asks the app. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @SessionOnly()
  @Post(':id/key')
  @HttpCode(200)
  replaceKey(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: ReplaceKeyDto,
  ): Promise<KeyReplaced> {
    return this.keys.replace(requirePrincipal(req), this.validId(id), {
      credential: body.credential,
      confirmed: body.confirmed,
    });
  }

  /** Refuses with 409 + the references payload while env slots reference it; `?force=true` cascades the slots away. */
  @Scope('connection:write')
  @Delete(':id')
  async remove(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('force') force?: string,
  ): Promise<{ status: string }> {
    this.validId(id);
    const userId = this.userId(req);
    if (force !== 'true') {
      const owned = await this.connections.managedRef(userId, id);
      const held = owned && (await this.environments.referencesOf(id, requirePrincipal(req)));
      if (held && held.references.length + held.unlisted > 0) {
        throw new HttpException(
          {
            detail: 'At least one environment uses this account, so what runs there would fail without it',
            code: 'CONNECTION_IN_USE',
            ...held,
          },
          409,
        );
      }
    }
    const removed = await this.connections.delete(userId, id);
    if (!removed) throw new HttpException({ detail: 'Connection not found' }, 404);
    return { status: 'deleted' };
  }

  /** Liveness probe, as deep as the auth type honestly allows; throttled because each probe can hit a provider. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Scope('connection:write')
  @Post(':id/test')
  @HttpCode(200)
  async test(@Req() req: Request, @Param('id') id: string): Promise<ConnectionTestResult> {
    const result = await this.connections.test(this.userId(req), id);
    if (!result) throw new HttpException({ detail: 'Connection not found' }, 404);
    return result;
  }
}

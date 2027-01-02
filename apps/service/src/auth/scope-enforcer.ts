import { ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

import { loggedUrl } from '../common/request-log-redaction';
import { isTeamKey, type Principal } from './principal';
import { SCOPE_METADATA, TEAM_KEY_METADATA } from './scope.decorator';
import { type ApiScope, NON_GRANTABLE_SCOPE, scopeSatisfied, teamNameOf } from './scopes';

/**
 * Scope check for API keys: sessions pass, keys need the route's scope, unannotated denies.
 * Must be called from AuthGuard, NOT registered globally — Nest runs global guards before any principal exists.
 */
@Injectable()
export class ScopeEnforcer {
  private readonly logger = new Logger(ScopeEnforcer.name);

  constructor(private readonly reflector: Reflector) {}

  /** Refuses a key or agent of a team workspace a route that isn't marked open to them. Asked before {@link enforce}: no scope would open it. */
  refuseClosed(principal: Principal, context: ExecutionContext): void {
    const targets = [context.getHandler(), context.getClass()];
    if (!isTeamKey(principal) || this.reflector.getAllAndOverride<boolean>(TEAM_KEY_METADATA, targets))
      return;
    throw new ForbiddenException({
      detail:
        'This endpoint is not available to the API keys and assistants of a team workspace. Use a signed-in session.',
      code: 'closed_to_team_keys',
    });
  }

  enforce(principal: Principal, context: ExecutionContext): void {
    if (principal.kind !== 'api_key') return;

    const declared = this.reflector.getAllAndOverride<ApiScope[] | undefined>(SCOPE_METADATA, [
      context.getHandler(),
      context.getClass(),
    ]);
    const required = declared ?? [];

    if (required.length === 0) {
      const req = context.switchToHttp().getRequest<Request>();
      this.logger.warn(`API-key request denied: ${req.method} ${loggedUrl(req.path)} declares no scope`);
      throw new ForbiddenException({
        detail: 'This endpoint is not available to API keys. Use a signed-in session.',
        code: 'session_required',
      });
    }

    if (required.some((scope) => scopeSatisfied(principal.scopes, scope))) return;

    if (required.includes(NON_GRANTABLE_SCOPE)) {
      throw new ForbiddenException({ detail: 'API keys cannot manage API keys. Use a signed-in session.' });
    }
    throw missingScope(isTeamKey(principal) ? required.map(teamNameOf) : required);
  }
}

/** A key's refusal for lacking every one of `required`, worded alike wherever it is asked; `because` says why a route asks it of only some requests. */
export function missingScope(required: readonly string[], because?: string): ForbiddenException {
  const named = required.map((s) => `"${s}"`).join(' or ');
  return new ForbiddenException({
    detail: `This API key is missing the ${named} scope${because ? `: ${because}` : ''}.`,
  });
}

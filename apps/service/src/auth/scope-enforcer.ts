import { ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

import { loggedUrl } from '../common/request-log-redaction';
import type { Principal } from './principal';
import { SCOPE_METADATA } from './scope.decorator';
import { type ApiScope, NON_GRANTABLE_SCOPE, scopeSatisfied } from './scopes';

/**
 * Scope check for API keys: sessions pass, keys need the route's scope, unannotated denies.
 * Must be called from AuthGuard, NOT registered globally — Nest runs global guards before any principal exists.
 */
@Injectable()
export class ScopeEnforcer {
  private readonly logger = new Logger(ScopeEnforcer.name);

  constructor(private readonly reflector: Reflector) {}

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
    throw missingScope(required);
  }
}

/** A key's refusal for lacking every one of `required`, worded alike wherever it is asked; `because` says why a route asks it of only some requests. */
export function missingScope(required: readonly ApiScope[], because?: string): ForbiddenException {
  const named = required.map((s) => `"${s}"`).join(' or ');
  return new ForbiddenException({
    detail: `This API key is missing the ${named} scope${because ? `: ${because}` : ''}.`,
  });
}

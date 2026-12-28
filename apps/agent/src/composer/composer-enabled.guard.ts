import { CanActivate, ExecutionContext, HttpException, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import type { Request } from 'express';

import { ComposerAvailability, DISABLED_MESSAGE } from './composer-availability.service';
import { callerOf } from './caller-context';

const WITHOUT_KEY = 'composer:without-key';

/** For a route that runs no model, such as deleting a chat: it answers a caller without an Anthropic key too. */
export const WithoutKey = (): MethodDecorator => SetMetadata(WITHOUT_KEY, true);

/**
 * Gates the composer's functional endpoints on it actually being configured.
 * Listed BEFORE ComposerAuthGuard so an unconfigured instance answers "not
 * configured" rather than "not authenticated" — guards run in declaration
 * order, and the misleading 401 is exactly what sends operators hunting for
 * the wrong problem.
 */
@Injectable()
export class ComposerEnabledGuard implements CanActivate {
  constructor(
    private readonly availability: ComposerAvailability,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const caller = callerOf(req);
    // No well-formed bearer: whose key would we even look for? Let ComposerAuthGuard answer 401.
    const withoutKey = this.reflector.get<boolean | undefined>(WITHOUT_KEY, context.getHandler()) === true;
    const reason = await this.availability.disabledReason(caller, {
      keyless: caller.token === null || withoutKey,
    });
    if (reason === null) return true;
    throw new HttpException(
      { message: DISABLED_MESSAGE[reason], reason },
      reason === 'rate_limited' ? 429 : 503,
    );
  }
}

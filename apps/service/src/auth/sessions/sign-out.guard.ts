import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';

import type { EnvConfig } from '../../config/env.config';
import { AuthGuard } from '../auth.guard';
import { siteRefreshCookie } from './refresh-cookie';

/** Sign-out's door: a refresh cookie from this site names the session to end, so a lapsed access token never keeps it alive; without one the caller must be a signed-in session. */
@Injectable()
export class SignOutGuard implements CanActivate {
  constructor(
    private readonly auth: AuthGuard,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    if (siteRefreshCookie(req, this.config.get('env', { infer: true })) !== null) return true;
    return this.auth.canActivate(context);
  }
}

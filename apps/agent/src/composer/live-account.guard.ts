import {
  CanActivate,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';

import type { EnvConfig } from '../config/env.config';
import { verifiedCaller } from './caller-context';
import { DISABLED_MESSAGE } from './composer-availability.service';

const ASK_TIMEOUT_MS = 5_000;

/** After ComposerAuthGuard, asks workflow-service whether the caller's account is still live before any thread is read or written: a deleted account's unexpired session is refused here as there. */
@Injectable()
export class LiveAccountGuard implements CanActivate {
  private readonly logger = new Logger(LiveAccountGuard.name);

  constructor(private readonly config: ConfigService<{ env: EnvConfig }, true>) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const env = this.config.get('env', { infer: true });
    if (env.mockAuth) return true;
    const { token, address } = verifiedCaller(context.switchToHttp().getRequest<Request>());
    if (!token) throw new UnauthorizedException({ message: 'Not authenticated' });
    let status: number;
    try {
      const res = await fetch(`${env.workflowServiceUrl}/api/auth/me`, {
        headers: {
          authorization: `Bearer ${token}`,
          ...(address ? { 'x-forwarded-for': address } : {}),
        },
        signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      });
      status = res.status;
    } catch (err) {
      this.logger.warn(
        `could not ask workflow-service who the caller is: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ServiceUnavailableException({
        message: 'Sarati is unreachable right now — try again in a moment.',
      });
    }
    if (status === 401) throw new UnauthorizedException({ message: 'Invalid token' });
    if (status >= 200 && status < 300) return true;
    if (status === 429) {
      throw new HttpException({ message: DISABLED_MESSAGE.rate_limited, reason: 'rate_limited' }, 429);
    }
    this.logger.warn(`workflow-service answered ${status} asking who the caller is`);
    throw new ServiceUnavailableException({
      message: 'Sarati is unreachable right now — try again in a moment.',
    });
  }
}

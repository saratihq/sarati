import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { errors as joseErrors, jwtVerify } from 'jose';
import type { Request } from 'express';

import { readBearer } from '../common/bearer';
import type { EnvConfig } from '../config/env.config';

/** Mirrors workflow-service's LOCAL_ISSUER — only its sessions carry it. */
export const LOCAL_ISSUER = 'orchestr:local';

const CALLER_TOKEN = Symbol('composerCallerToken');
const CALLER_SUB = Symbol('composerCallerSub');

/** The one identity every MOCK_AUTH caller shares — dev only (no token, no sub). */
export const MOCK_USER_KEY = 'mock-user';

export function callerTokenOf(req: Request): string | null {
  return (req as unknown as Record<symbol, string | null>)[CALLER_TOKEN] ?? null;
}

/** The verified `sub` — the durable composer-thread key (user, workflow). */
export function callerSubOf(req: Request): string | null {
  return (req as unknown as Record<symbol, string | null>)[CALLER_SUB] ?? null;
}

/** The user id a local session names, null when it names none; throws when it is not a valid local session, so the guard can still say "Token expired". */
export async function verifyLocalSession(token: string, secret: string): Promise<string | null> {
  const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
    issuer: LOCAL_ISSUER,
    algorithms: ['HS256'],
  });
  return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
}

/** Caller auth on /api/composer/*: a workflow-service session signed with SECRET_KEY, whose bearer tool calls forward so they run as the caller; MOCK_AUTH bypasses. */
@Injectable()
export class ComposerAuthGuard implements CanActivate {
  private readonly logger = new Logger(ComposerAuthGuard.name);

  constructor(private readonly config: ConfigService<{ env: EnvConfig }, true>) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const env = this.config.get('env', { infer: true });
    const req = context.switchToHttp().getRequest<Request>();

    if (env.mockAuth) {
      (req as unknown as Record<symbol, string | null>)[CALLER_TOKEN] = null;
      (req as unknown as Record<symbol, string | null>)[CALLER_SUB] = MOCK_USER_KEY;
      return true;
    }

    const credential = readBearer(req.headers.authorization);
    if (credential.kind === 'absent') throw new UnauthorizedException({ message: 'Not authenticated' });
    if (credential.kind === 'malformed') throw new UnauthorizedException({ message: 'Invalid token' });

    const sub = await this.sessionSub(credential.token, env.serviceSharedSecret);
    (req as unknown as Record<symbol, string | null>)[CALLER_TOKEN] = credential.token;
    (req as unknown as Record<symbol, string | null>)[CALLER_SUB] = sub;
    return true;
  }

  private async sessionSub(token: string, secret: string | null): Promise<string> {
    let expired = false;
    if (secret) {
      try {
        const sub = await verifyLocalSession(token, secret);
        if (sub !== null) return sub;
      } catch (err) {
        expired = err instanceof joseErrors.JWTExpired;
        this.logger.warn(`token rejected: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new UnauthorizedException({ message: expired ? 'Token expired' : 'Invalid token' });
  }
}

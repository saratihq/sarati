import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { map, type Observable } from 'rxjs';

import type { EnvConfig } from '../../config/env.config';
import { isIdShape } from '../../database/ids';

/** The refresh cookie's name (persisted: renaming it signs everyone out). */
export const REFRESH_COOKIE_NAME = 'sarati_refresh';

/** The one path the refresh cookie is sent to (persisted). */
export const REFRESH_COOKIE_PATH = '/api/auth/session';

/** Where a response that grants a session carries its refresh cookie; a symbol, so JSON never serializes it into a body. */
export const REFRESH_COOKIE: unique symbol = Symbol('sarati.refresh-cookie');

/** A refresh cookie's value, `<session id>.<secret>`, and when its session ends. */
export interface RefreshCookie {
  value: string;
  expiresAt: Date;
}

/** A body that grants a session, carrying its refresh cookie for {@link SessionCookieInterceptor}. */
export interface CarriesRefresh {
  readonly [REFRESH_COOKIE]: RefreshCookie;
}

const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** A new refresh secret, and the digest its row stores. */
export function newRefreshSecret(): { secret: string; hash: string } {
  const secret = randomBytes(32).toString('base64url');
  return { secret, hash: refreshHashOf(secret) };
}

/** The digest a session row stores for a refresh secret: SHA-256, hex. */
export function refreshHashOf(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Whether `secret` is the one `hash` was taken of, in time that does not depend on where they differ. */
export function refreshMatches(secret: string, hash: string | null): boolean {
  if (hash === null) return false;
  const presented = Buffer.from(refreshHashOf(secret), 'hex');
  const held = Buffer.from(hash, 'hex');
  return presented.length === held.length && timingSafeEqual(presented, held);
}

/** The session id and secret a refresh cookie carries, or null for one this build did not set. */
export function parseRefreshCookie(header: string | undefined): { sessionId: string; secret: string } | null {
  const raw = (header ?? '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${REFRESH_COOKIE_NAME}=`))
    ?.slice(REFRESH_COOKIE_NAME.length + 1);
  const [sessionId, secret, ...rest] = (raw ?? '').split('.');
  if (rest.length > 0 || !sessionId || !isIdShape(sessionId) || !secret || !SECRET_SHAPE.test(secret)) {
    return null;
  }
  return { sessionId, secret };
}

function cookieHeader(value: string, maxAgeSeconds: number, env: EnvConfig): string {
  const secure = env.frontendUrl.startsWith('https:') ? '; Secure' : '';
  return `${REFRESH_COOKIE_NAME}=${value}; Path=${REFRESH_COOKIE_PATH}; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${secure}`;
}

/** The Set-Cookie value that stores `cookie` until its session ends. */
export function refreshCookieHeader(cookie: RefreshCookie, env: EnvConfig): string {
  const maxAge = Math.max(0, Math.floor((cookie.expiresAt.getTime() - Date.now()) / 1000));
  return cookieHeader(cookie.value, maxAge, env);
}

/** The Set-Cookie value that removes the refresh cookie. */
export function clearedRefreshCookieHeader(env: EnvConfig): string {
  return cookieHeader('', 0, env);
}

/** Marks an answer that may carry a token `no-store`, and sets the refresh cookie of one that grants a session; the body itself never carries it. */
@Injectable()
export class SessionCookieInterceptor implements NestInterceptor {
  constructor(private readonly config: ConfigService<{ env: EnvConfig }, true>) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = context.switchToHttp().getResponse<Response>();
    res.setHeader('Cache-Control', 'no-store');
    return next.handle().pipe(
      map((body: unknown) => {
        const cookie = (body as Partial<CarriesRefresh> | null | undefined)?.[REFRESH_COOKIE];
        if (cookie)
          res.setHeader('Set-Cookie', refreshCookieHeader(cookie, this.config.get('env', { infer: true })));
        return body;
      }),
    );
  }
}

/** What a session row records about the browser that holds it. */
export interface SessionMeta {
  userAgent: string | null;
  ip: string | null;
}

const USER_AGENT_LIMIT = 256;

/** The user agent and address of the request, as a session row keeps them. */
export function sessionMetaOf(req: Request): SessionMeta {
  const agent = req.headers['user-agent'];
  return { userAgent: agent ? agent.slice(0, USER_AGENT_LIMIT) : null, ip: req.ip ?? null };
}

import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP, isIPv4 } from 'node:net';

import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { map, type Observable } from 'rxjs';

import { rateLimitKey } from '../../common/rate-limit-key';
import { cutText } from '../../common/whole-json';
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

const SECRET_BODY_BYTES = 32;
const SECRET_TAG_BYTES = 16;
const SECRET_SHAPE = /^[A-Za-z0-9_-]{64}$/;

/** A refresh secret, and the digest its row stores. */
export interface RefreshSecret {
  secret: string;
  hash: string;
}

function refreshKey(serverSecret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', serverSecret, '', 'sarati refresh secret', 32));
}

function tagOf(sessionId: string, body: Buffer, key: Buffer): Buffer {
  return createHmac('sha256', key)
    .update(`tag.${sessionId}.`)
    .update(body)
    .digest()
    .subarray(0, SECRET_TAG_BYTES);
}

function sealed(sessionId: string, body: Buffer, serverSecret: string): RefreshSecret {
  const secret = Buffer.concat([body, tagOf(sessionId, body, refreshKey(serverSecret))]).toString(
    'base64url',
  );
  return { secret, hash: refreshHashOf(secret) };
}

/** A new random refresh secret for `sessionId`, tagged so this server can tell it issued it. */
export function newRefreshSecret(sessionId: string, serverSecret: string): RefreshSecret {
  return sealed(sessionId, randomBytes(SECRET_BODY_BYTES), serverSecret);
}

/** The secret a refresh presenting `secret` rotates to: derived from it, so a retry of that refresh is answered with the same one. */
export function nextRefreshSecret(sessionId: string, secret: string, serverSecret: string): RefreshSecret {
  const body = createHmac('sha256', refreshKey(serverSecret)).update(`next.${sessionId}.${secret}`).digest();
  return sealed(sessionId, body, serverSecret);
}

/** Whether this server issued `secret` for `sessionId`, current or long rotated away; a forged one is not. */
export function issuedFor(sessionId: string, secret: string, serverSecret: string): boolean {
  const raw = Buffer.from(secret, 'base64url');
  if (raw.length !== SECRET_BODY_BYTES + SECRET_TAG_BYTES) return false;
  const tag = tagOf(sessionId, raw.subarray(0, SECRET_BODY_BYTES), refreshKey(serverSecret));
  return timingSafeEqual(tag, raw.subarray(SECRET_BODY_BYTES));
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

/** Whether the browser says a cookie-authenticated request comes from this site: same-site by `Sec-Fetch-Site`, or from an allowed origin. */
export function fromThisSite(req: Request, env: EnvConfig): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site === 'same-origin' || site === 'same-site') return true;
  const origin = req.headers.origin;
  return origin !== undefined && env.corsOriginList.includes(origin);
}

/** The refresh cookie a request from this site carries; null for any other request, or one without it. */
export function siteRefreshCookie(
  req: Request,
  env: EnvConfig,
): { sessionId: string; secret: string } | null {
  return fromThisSite(req, env) ? parseRefreshCookie(req.headers.cookie) : null;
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

/** What a session row records about the browser that holds it, and the network its request counts against. */
export interface SessionMeta {
  userAgent: string | null;
  ip: string | null;
  /** The request's `rateLimitKey`, which an address's emailed-code budget counts it against; never stored. */
  network: string;
}

const USER_AGENT_LIMIT = 256;

/** A client address as an `inet` column takes it: an IPv6 zone dropped, an IPv4-mapped address unwrapped, and anything not an address null. */
export function storedAddressOf(ip: string | undefined): string | null {
  const bare = (ip ?? '').split('%')[0]!;
  const mapped = /^::ffff:/i.test(bare) ? bare.slice('::ffff:'.length) : null;
  if (mapped !== null && isIPv4(mapped)) return mapped;
  return isIP(bare) ? bare : null;
}

/** The user agent and address of the request, as a session row keeps them, and its network. */
export function sessionMetaOf(req: Request): SessionMeta {
  const agent = req.headers['user-agent'];
  return {
    userAgent: agent ? cutText(agent, USER_AGENT_LIMIT) : null,
    ip: storedAddressOf(req.ip),
    network: rateLimitKey(req.ip),
  };
}

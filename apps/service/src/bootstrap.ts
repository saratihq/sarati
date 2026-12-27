import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import { json, urlencoded } from 'express';
import { Logger } from 'nestjs-pino';

import { DomainError } from './common/domain-error';
import { genRequestId } from './common/request-id';
import { whole } from './common/whole-json';
import type { EnvConfig } from './config/env.config';
import { MCP_PREFIX, OAUTH_PREFIX } from './mcp-auth/urls';
import { dataRefusal } from './runtime/stored-data';
import { HOOKS_PREFIX } from './triggers/canvas/webhook-url';
import { INBOUND_PATHS, inboundBody } from './triggers/inbound-body';

// A delivery's route knows whether an app sent it, whose refused event becomes a failed run; MCP answers in JSON-RPC.
const JUDGE_THEIR_OWN: readonly string[] = [`/${HOOKS_PREFIX}/`, `/${MCP_PREFIX}/`];
// Agent sign-in sends the browser back with its refusal, in OAuth's terms.
const JUDGE_THEIR_QUERY: readonly string[] = [...JUDGE_THEIR_OWN, `/${OAUTH_PREFIX}/authorize/`];

/** Sign-in and agent sign-in, open to callers without an account: none of their bodies is longer than a few KB. */
export const SMALL_BODY_PATHS: readonly string[] = ['/api/auth', `/${OAUTH_PREFIX}`];

// In any case, as Express routes a path.
const under = (prefixes: readonly string[], req: Request): boolean =>
  prefixes.some((prefix) => `${req.path.toLowerCase()}/`.startsWith(prefix));

/**
 * Shared app wiring for main.ts and the e2e harness — identical middleware
 * order in tests and production:
 *   request-id → CORS → no NUL in the address → inbound body reader → OAuth form parser → small JSON parser for sign-in → JSON parser → stored-data check, text made whole → routes.
 */
export function configureApp(app: INestApplication): EnvConfig {
  app.useLogger(app.get(Logger));

  const env = app.get(ConfigService<{ env: EnvConfig }, true>).get('env', { infer: true });

  const express = app.getHttpAdapter().getInstance() as {
    set: (key: string, value: unknown) => void;
  };
  // A hop count, never `true`: Express would then take the left-most X-Forwarded-For entry, which the client writes.
  if (env.trustProxyHops > 0) express.set('trust proxy', env.trustProxyHops);

  // Request id first — logs and error responses all see the same id.
  app.use((req: Request, res: Response, next: NextFunction) => {
    (req as unknown as { id: string }).id = genRequestId(req, res);
    next();
  });

  // Before the body readers, so a browser can read their refusals too.
  app.enableCors({
    origin: [...env.corsOriginList],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Org-Id', 'Idempotency-Key'],
    // The export's filename, and how long a refusal asks the browser client to wait.
    exposedHeaders: ['Content-Disposition', 'Retry-After'],
  });

  // Postgres takes a NUL in no text. A webhook's query is its app's, and nothing reads it.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const read = under(JUDGE_THEIR_QUERY, req) ? req.path : req.originalUrl;
    next(
      read.includes('%00') ? new DomainError("The address can't hold a NUL character (%00)", 400) : undefined,
    );
  });

  // Must precede json(), which then skips the request because its body is already read.
  app.use(INBOUND_PATHS, ...inboundBody(env.maxRequestBodyBytes));
  app.use(
    [`/${OAUTH_PREFIX}/token`, `/${OAUTH_PREFIX}/revoke`],
    urlencoded({ extended: false, limit: '16kb' }),
  );
  // MAX_REQUEST_BODY_BYTES doesn't raise it: anyone can send these.
  app.use(SMALL_BODY_PATHS, json({ limit: '64kb' }));
  app.use(json({ limit: env.maxRequestBodyBytes }));
  // Before validation, which walks a body with recursion.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const judged = under(JUDGE_THEIR_OWN, req);
    const refusal = judged ? null : dataRefusal(req.body, env.maxRequestBodyBytes, 400);
    // An app's delivery is handed on as it came, and MCP's body is made whole at its own door (#36).
    if (!judged && !refusal) req.body = whole<unknown>(req.body);
    next(refusal ?? undefined);
  });

  app.enableShutdownHooks();
  return env;
}

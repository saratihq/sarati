import type { Request } from 'express';

import { bearerToken } from '../common/bearer';
import type { CallerContext } from '../config/platform-keys.client';
import { callerTokenOf } from './composer-auth.guard';

/**
 * The caller as workflow-service will see them: their own bearer, and the org they are acting in.
 * The composer never decides whose keys a turn uses — it forwards these and the service resolves.
 */
export function callerOf(req: Request): CallerContext {
  const raw = req.headers['x-org-id'];
  const orgId = (Array.isArray(raw) ? raw[0] : raw)?.trim() || null;
  return { token: bearerToken(req.headers.authorization), orgId, address: req.ip ?? null };
}

/** The caller as the auth guard verified them: that bearer, with the org and address the request names. */
export function verifiedCaller(req: Request): CallerContext {
  return { ...callerOf(req), token: callerTokenOf(req) };
}

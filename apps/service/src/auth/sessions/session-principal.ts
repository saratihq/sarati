import type { Request } from 'express';

import { DomainError } from '../../common/domain-error';
import { requirePrincipal, type UserPrincipal } from '../principal';

/** A caller signed in through a session row. */
export type SessionPrincipal = UserPrincipal & { sessionId: string };

/** The refusal for a session that has ended, or a refresh cookie that names none. */
export function sessionEnded(): DomainError {
  return new DomainError('Your session has ended — sign in again.', 401, { code: 'session_ended' });
}

/** The caller as a session; refused for an API key, or a Clerk or mock caller no session row backs. */
export function sessionPrincipal(req: Request): SessionPrincipal {
  const principal = requirePrincipal(req);
  if (principal.kind !== 'user' || principal.sessionId === null) {
    throw new DomainError('Only a signed-in session can do this.', 403, { code: 'session_required' });
  }
  return { ...principal, sessionId: principal.sessionId };
}

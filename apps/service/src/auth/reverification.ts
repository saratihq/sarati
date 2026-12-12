import { DomainError } from '../common/domain-error';
import type { Principal } from './principal';

/** A session whose holder last signed in or re-verified longer ago than this confirms it is them before a sensitive act. */
export const REAUTH_AFTER_MS = 10 * 60_000;

/** Whether `principal` is a session whose holder signed in or re-verified within {@link REAUTH_AFTER_MS}; never an API key. */
export function recentlyVerified(principal: Principal): boolean {
  if (principal.kind !== 'user' || !principal.signedInAt) return false;
  return Date.now() - principal.signedInAt.getTime() <= REAUTH_AFTER_MS;
}

/** Refuse a sensitive act unless {@link recentlyVerified}: 403 `reauth_required`, which the client answers by confirming in place. */
export function assertRecentlyVerified(principal: Principal): void {
  if (!recentlyVerified(principal)) {
    throw new DomainError("Confirm it's you to continue.", 403, { code: 'reauth_required' });
  }
}

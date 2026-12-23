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

/** 429 once ten wrong passwords, or ten wrong codes, within an hour paused confirming it's you in the session that gave them, or in every one opened through the provider `issuer`, and when to try again. */
export function confirmPaused(retryAfterS: number, issuer: string | null): DomainError {
  return new DomainError("Too many wrong tries here — confirming it's you is paused for now.", 429, {
    code: 'confirm_paused',
    retry_after_s: retryAfterS,
    ...(issuer ? { issuer } : {}),
  });
}

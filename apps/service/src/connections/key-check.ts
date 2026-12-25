import type { KeyCheck } from '@sarati/actions-sdk';

import { accountProbeFor } from '../providers/account-probes';
import { isSdkActionType, sdkAuthScheme } from '../providers/sdk-actions.registry';
import { storedAccount } from './account-identity';

const SIGNED_IN = new Set(['managed', 'oauth2']);

/** The read that tells whether an app takes a key pasted for it, where it has one. */
export function keyCheckOf(provider: string): KeyCheck | undefined {
  const scheme = sdkAuthScheme(provider);
  return scheme && 'keyCheck' in scheme ? scheme.keyCheck : undefined;
}

/** Whether a test of a connection can learn anything: of its sign-in, or of its key, from a read made for it or from asking whose account it is. */
export function checkable(provider: string, authType: string): boolean {
  if (SIGNED_IN.has(authType) || keyCheckOf(provider)) return true;
  const probe = accountProbeFor(provider);
  return probe !== undefined && isSdkActionType(probe.actionId);
}

/** Whether a pasted key could be asked about and never was: a sign-in has proven itself, and so has a key whose account is known. */
export function neverChecked(key: {
  provider: string;
  authType: string;
  lastCheckedAt: Date | null;
  account: unknown;
}): boolean {
  if (SIGNED_IN.has(key.authType) || key.lastCheckedAt || storedAccount(key.account)) return false;
  return checkable(key.provider, key.authType);
}

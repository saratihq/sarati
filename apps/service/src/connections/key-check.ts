import type { KeyCheck } from '@sarati/actions-sdk';

import { accountProbeFor } from '../providers/account-probes';
import { isSdkActionType, sdkAuthScheme } from '../providers/sdk-actions.registry';

/** The read that tells whether an app takes a key pasted for it, where it has one. */
export function keyCheckOf(provider: string): KeyCheck | undefined {
  const scheme = sdkAuthScheme(provider);
  return scheme && 'keyCheck' in scheme ? scheme.keyCheck : undefined;
}

/** Whether a test of a connection can learn anything: of its sign-in, or of its key, from a read made for it or from asking whose account it is. */
export function checkable(provider: string, authType: string): boolean {
  if (authType === 'managed' || authType === 'oauth2' || keyCheckOf(provider)) return true;
  const probe = accountProbeFor(provider);
  return probe !== undefined && isSdkActionType(probe.actionId);
}

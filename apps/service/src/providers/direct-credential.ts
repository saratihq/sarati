import type { AuthScheme, DirectCredential } from '@sarati/actions-sdk';

import type { CredentialGap } from '../connections/run-as-account';

/** Shape a credential into a {@link DirectCredential} for the declared scheme, or `null` → the caller's 422. */
export function toDirectCredential(scheme: AuthScheme, credential: unknown): DirectCredential | null {
  if (scheme.type === 'basic') {
    const c = asRecord(credential);
    const username = typeof c?.username === 'string' ? c.username : '';
    const password = typeof c?.password === 'string' ? c.password : '';
    if (!username && !password) return null;
    return { type: 'basic', username, password };
  }
  const token = extractToken(credential);
  if (!token) return null;
  return scheme.type === 'apiKey' ? { type: 'apiKey', value: token } : { type: 'bearer', token };
}

/** What a connected credential lacks to sign in on this scheme, and what to reconnect it with. */
export function credentialGap(scheme: AuthScheme): CredentialGap {
  return scheme.type === 'basic'
    ? {
        lacks: 'has no username and password',
        fix: 'reconnect it with an email or username plus an API token or password',
      }
    : { lacks: 'has no API key or token', fix: 'reconnect it with one' };
}

/** {@link credentialGap} as one clause. */
export function unusableCredential(scheme: AuthScheme): string {
  const gap = credentialGap(scheme);
  return `${gap.lacks} — ${gap.fix}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

/** Pull a token out of a stored/inline credential across the common shapes. */
export function extractToken(credential: unknown): string | null {
  if (typeof credential === 'string') return credential || null;
  const c = asRecord(credential);
  if (c) {
    for (const key of ['access_token', 'token', 'api_key', 'apiKey', 'secret_text', 'value']) {
      const value = c[key];
      if (typeof value === 'string' && value) return value;
    }
  }
  return null;
}

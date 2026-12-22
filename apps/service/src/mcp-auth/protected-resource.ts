import { SetMetadata } from '@nestjs/common';

import type { AgentSignInUrls } from './urls';

export const PROTECTED_RESOURCE = 'sarati:oauth-protected-resource';

/** Marks the route an agent's access token is spent at: the only one that accepts one, and whose refusals say where to sign in. */
export const ProtectedResource = (): ClassDecorator & MethodDecorator =>
  SetMetadata(PROTECTED_RESOURCE, true);

/** Why a request to the protected resource was refused, as RFC 6750 §3.1 names it; none for a request that sent no token. */
export type BearerError = 'invalid_token' | 'insufficient_scope';

/** The `WWW-Authenticate` value a refusal of the protected resource carries: why, where its metadata is, and the scopes it takes. */
export function bearerChallenge(
  urls: AgentSignInUrls,
  scopes: readonly string[],
  error?: BearerError,
): string {
  const params = [`resource_metadata="${urls.resourceMetadata}"`, `scope="${scopes.join(' ')}"`];
  return `Bearer ${[...(error ? [`error="${error}"`] : []), ...params].join(', ')}`;
}

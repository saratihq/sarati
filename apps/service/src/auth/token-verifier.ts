import type { KeyHolder } from './scopes';

/** The pluggable-auth seam: each verifier turns a bearer token into an identity claim, tried in order. */
export interface VerifiedIdentity {
  /** A pre-resolved local user id (e.g. an API key already identifies its owner). */
  userId?: string;
  /** Set by the API-key and agent-token verifiers — its presence marks the caller as a key, not a session. */
  apiKey?: {
    id: string;
    name: string | null;
    clientId: string | null;
    scopes: string[] | null;
    orgId: string;
    holder: KeyHolder;
  };
  /** Set only for an agent's access token: the one resource it may be spent at (RFC 8707), refused everywhere else. */
  audience?: string;
  /** The session row an access token names; the guard accepts it only while that row is live. */
  sessionId?: string;
  /** When this token's holder last signed in or re-verified, as the token itself says. */
  authenticatedAt?: Date;
}

export interface TokenVerifier {
  readonly name: string;
  /** Whether checking this token takes a query, rather than its signature alone. */
  looksUp(token: string): boolean;
  /** Returns identity, or null when this verifier doesn't handle the token shape.
   *  Throws TokenExpiredError / InvalidTokenError for tokens it owns but rejects. */
  verify(token: string): Promise<VerifiedIdentity | null>;
}

export const TOKEN_VERIFIERS = Symbol('TOKEN_VERIFIERS');

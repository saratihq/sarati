const BEARER_SCHEME = /^Bearer[ \t]+(.*)$/is;
const TOKEN68 = /^[A-Za-z0-9._~+/-]+=*$/;

/** An `Authorization` header read as a Bearer credential (RFC 6750 §2.1; the scheme is case-insensitive). */
export type BearerCredential = { kind: 'absent' } | { kind: 'malformed' } | { kind: 'token'; token: string };

/** `absent` when the header names no Bearer scheme or no token after it, `malformed` when what follows the scheme is not token68. */
export function readBearer(header: string | undefined): BearerCredential {
  const rest = BEARER_SCHEME.exec(header ?? '')?.[1];
  if (!rest) return { kind: 'absent' };
  return TOKEN68.test(rest) ? { kind: 'token', token: rest } : { kind: 'malformed' };
}

/** The token of a well-formed Bearer credential, or null. */
export function bearerToken(header: string | undefined): string | null {
  const credential = readBearer(header);
  return credential.kind === 'token' ? credential.token : null;
}

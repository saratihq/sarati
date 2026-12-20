const BEARER_CREDENTIALS = /^Bearer[ \t]+([A-Za-z0-9._~+/-]+=*)$/i;

/** The token of `Authorization: Bearer <token68>` (RFC 6750 §2.1; the scheme is case-insensitive), or null when the header is no such credential. */
export function bearerToken(header: string | undefined): string | null {
  return BEARER_CREDENTIALS.exec(header ?? '')?.[1] ?? null;
}

import { SignJWT, errors as joseErrors, jwtVerify } from 'jose';

import { isIdShape } from '../../database/ids';
import { ACCESS_TTL_SECONDS } from '../limits';
import { methodOf, type SessionMethod } from './session-method';

/** Only this verifier accepts this issuer, so a local session can never be mistaken for a Clerk one. */
export const LOCAL_ISSUER = 'orchestr:local';

/** What an access token names: its session row, the account, and how it was signed in. */
export interface AccessClaims {
  sessionId: string;
  userId: string;
  via: SessionMethod;
}

/** A minted access token and when it expires. */
export interface AccessToken {
  token: string;
  expiresAt: string;
}

function keyOf(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

/** A signed access token for the session `sessionId`; its `iat` is when the holder last proved who they are, which an earlier release reads as the sign-in. */
export async function mintAccess(
  claims: AccessClaims & { authenticatedAt: Date },
  secret: string,
): Promise<AccessToken> {
  const expires = Math.floor(Date.now() / 1000) + ACCESS_TTL_SECONDS;
  const via = claims.via.method === 'oidc' ? { method: 'oidc', idp: claims.via.idp } : { method: 'password' };
  const token = await new SignJWT({ ...via, sid: claims.sessionId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(LOCAL_ISSUER)
    .setSubject(claims.userId)
    .setIssuedAt(Math.floor(claims.authenticatedAt.getTime() / 1000))
    .setExpirationTime(expires)
    .sign(keyOf(secret));
  return { token, expiresAt: new Date(expires * 1000).toISOString() };
}

/** The claims this token carries and when its holder last proved who they are, or null when it is not one of ours or names no session; an EXPIRED one is ours and is rethrown, so it can be reported as expired. */
export async function readAccess(
  token: string,
  secret: string,
): Promise<(AccessClaims & { authenticatedAt: Date }) | null> {
  try {
    const { payload } = await jwtVerify(token, keyOf(secret), {
      issuer: LOCAL_ISSUER,
      algorithms: ['HS256'],
    });
    const via = methodOf(payload.method, payload.idp);
    const { sub, sid, iat } = payload;
    if (typeof sub !== 'string' || !sub || typeof sid !== 'string' || !isIdShape(sid) || !via) return null;
    if (typeof iat !== 'number') return null;
    return { sessionId: sid, userId: sub, via, authenticatedAt: new Date(iat * 1000) };
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) throw err;
    return null;
  }
}

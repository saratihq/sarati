import { randomUUID } from 'node:crypto';

import { SignJWT, decodeJwt } from 'jose';

import type { EnvConfig } from '../../config/env.config';
import { InvalidTokenError, TokenExpiredError } from '../auth.errors';
import { ACCESS_TTL_SECONDS } from '../limits';
import { LOCAL_ISSUER, mintAccess, readAccess } from './access-token';
import {
  clearedRefreshCookieHeader,
  issuedFor,
  newRefreshSecret,
  nextRefreshSecret,
  parseRefreshCookie,
  refreshCookieHeader,
  refreshMatches,
  storedAddressOf,
} from './refresh-cookie';
import { sessionRefusal } from './session-method';
import { LocalSessionVerifier } from './session.verifier';

const SECRET = 'a-test-secret-that-is-long-enough';
const IDP = 'https://idp.example.com/';
const SID = randomUUID();

const access = (over: Partial<Parameters<typeof mintAccess>[0]> = {}) =>
  mintAccess(
    { sessionId: SID, userId: 'user_1', via: { method: 'password' }, authenticatedAt: new Date(), ...over },
    SECRET,
  );

async function signed(claims: Record<string, unknown>, lifetime = 600): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(LOCAL_ISSUER)
    .setSubject('user_1')
    .setIssuedAt(now)
    .setExpirationTime(now + lifetime)
    .sign(new TextEncoder().encode(SECRET));
}

function verifierFor(env: { localAuthEnabled: boolean; issuers?: string[] }) {
  const full = {
    localAuthEnabled: env.localAuthEnabled,
    signInProviders: (env.issuers ?? []).map((issuerKey) => ({ issuerKey })),
    secretKey: SECRET,
  };
  return new LocalSessionVerifier({ get: () => full } as unknown as ConstructorParameters<
    typeof LocalSessionVerifier
  >[0]);
}

describe('access tokens', () => {
  it('name their session, the account and the method, live ten minutes, and date iat by the last proof of identity', async () => {
    const authenticatedAt = new Date(Date.now() - 5 * 60_000);
    const minted = await access({ via: { method: 'oidc', idp: IDP }, authenticatedAt });
    const claims = decodeJwt(minted.token);
    expect(claims).toMatchObject({ iss: LOCAL_ISSUER, sub: 'user_1', sid: SID, method: 'oidc', idp: IDP });
    expect(claims.iat).toBe(Math.floor(authenticatedAt.getTime() / 1000));
    expect(claims.exp! - Math.floor(Date.now() / 1000)).toBeGreaterThan(ACCESS_TTL_SECONDS - 5);
    expect(claims.exp! - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(ACCESS_TTL_SECONDS);
    expect(await readAccess(minted.token, SECRET)).toEqual({
      sessionId: SID,
      userId: 'user_1',
      via: { method: 'oidc', idp: IDP },
      authenticatedAt: new Date(Math.floor(authenticatedAt.getTime() / 1000) * 1000),
    });
  });

  it('refuse a token that names no session, an unknown method, or single sign-on without its issuer', async () => {
    expect(await readAccess(await signed({ method: 'password' }), SECRET)).toBeNull();
    expect(await readAccess(await signed({ method: 'password', sid: 'not-an-id' }), SECRET)).toBeNull();
    expect(await readAccess(await signed({ sid: SID }), SECRET)).toBeNull();
    expect(await readAccess(await signed({ method: 'magic-link', sid: SID }), SECRET)).toBeNull();
    expect(await readAccess(await signed({ method: 'oidc', sid: SID }), SECRET)).toBeNull();
  });

  it('are not ours under another secret, and report expiry rather than swallow it', async () => {
    expect(await readAccess((await access()).token, 'a-completely-different-secret-value')).toBeNull();
    await expect(readAccess(await signed({ method: 'password', sid: SID }, -60), SECRET)).rejects.toThrow();
  });
});

describe('the local session verifier', () => {
  it('turns expiry into TokenExpiredError, so the 401 says so', async () => {
    await expect(
      verifierFor({ localAuthEnabled: true }).verify(await signed({ method: 'password', sid: SID }, -60)),
    ).rejects.toBeInstanceOf(TokenExpiredError);
  });

  it('hands the guard the session to look up, and refuses a method that is off', async () => {
    const password = (await access()).token;
    const sso = (await access({ via: { method: 'oidc', idp: IDP } })).token;
    const authenticatedAt = new Date(Math.floor(decodeJwt(password).iat!) * 1000);
    expect(await verifierFor({ localAuthEnabled: true }).verify(password)).toEqual({
      userId: 'user_1',
      sessionId: SID,
      authenticatedAt,
    });
    const ssoOnly = verifierFor({ localAuthEnabled: false, issuers: [IDP] });
    await expect(ssoOnly.verify(password)).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(ssoOnly.verify(sso)).resolves.toEqual({
      userId: 'user_1',
      sessionId: SID,
      authenticatedAt: new Date(decodeJwt(sso).iat! * 1000),
    });
    await expect(verifierFor({ localAuthEnabled: true }).verify(sso)).rejects.toBeInstanceOf(
      InvalidTokenError,
    );
  });

  it('is inert when neither method is on', async () => {
    await expect(verifierFor({ localAuthEnabled: false }).verify((await access()).token)).resolves.toBeNull();
  });

  it('accepts a provider session only from a configured provider issuer, exactly', () => {
    const open = { passwords: true, issuers: new Set([IDP, 'https://github.com']) };
    expect(sessionRefusal({ method: 'oidc', idp: IDP }, open)).toBeNull();
    expect(sessionRefusal({ method: 'oidc', idp: 'https://github.com' }, open)).toBeNull();
    expect(sessionRefusal({ method: 'oidc', idp: 'https://idp.example.com' }, open)).toMatch(
      /no configured provider/,
    );
    expect(
      sessionRefusal({ method: 'oidc', idp: IDP }, { passwords: true, issuers: new Set<string>() }),
    ).toMatch(/no sign-in provider is configured/);
  });
});

describe('the refresh cookie', () => {
  const env = (frontendUrl: string) => ({ frontendUrl }) as EnvConfig;

  it('is HttpOnly, SameSite=Strict, sent only to the session path, Secure behind https, and lives as long as its session', () => {
    const expiresAt = new Date(Date.now() + 3_600_000);
    expect(refreshCookieHeader({ value: `${SID}.s`, expiresAt }, env('http://localhost:3100'))).toMatch(
      new RegExp(
        `^sarati_refresh=${SID}\\.s; Path=/api/auth/session; Max-Age=(3599|3600); HttpOnly; SameSite=Strict$`,
      ),
    );
    expect(refreshCookieHeader({ value: `${SID}.s`, expiresAt }, env('https://sarati.example'))).toMatch(
      /; SameSite=Strict; Secure$/,
    );
    expect(clearedRefreshCookieHeader(env('https://sarati.example'))).toBe(
      'sarati_refresh=; Path=/api/auth/session; Max-Age=0; HttpOnly; SameSite=Strict; Secure',
    );
  });

  it('is read only in the shape this build sets, among the other cookies a browser sends', () => {
    const { secret } = newRefreshSecret(SID, SECRET);
    expect(parseRefreshCookie(`theme=dark; sarati_refresh=${SID}.${secret}; x=1`)).toEqual({
      sessionId: SID,
      secret,
    });
    for (const header of [
      undefined,
      '',
      `sarati_refresh=${SID}`,
      `sarati_refresh=not-an-id.${secret}`,
      `sarati_refresh=${SID}.${secret}.extra`,
      `sarati_refresh=${SID}.${secret.slice(1)}`,
      `sarati_refresh=${SID}.${secret.slice(1)}!`,
      `other_refresh=${SID}.${secret}`,
    ]) {
      expect(parseRefreshCookie(header)).toBeNull();
    }
  });

  it('stores only a digest of its secret, and matches only that secret', () => {
    const { secret, hash } = newRefreshSecret(SID, SECRET);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(secret);
    expect(refreshMatches(secret, hash)).toBe(true);
    expect(refreshMatches(newRefreshSecret(SID, SECRET).secret, hash)).toBe(false);
    expect(refreshMatches(secret, null)).toBe(false);
  });

  it('carries a tag only this server can make for its session, so a forged secret is told apart from one it issued', () => {
    const issued = newRefreshSecret(SID, SECRET).secret;
    const rotated = nextRefreshSecret(SID, issued, SECRET).secret;
    expect(issuedFor(SID, issued, SECRET)).toBe(true);
    expect(issuedFor(SID, rotated, SECRET)).toBe(true);
    expect(issuedFor(randomUUID(), issued, SECRET)).toBe(false);
    expect(issuedFor(SID, issued, 'a-completely-different-secret-value')).toBe(false);
    expect(issuedFor(SID, 'A'.repeat(64), SECRET)).toBe(false);
    expect(issuedFor(SID, issued.slice(0, 43), SECRET)).toBe(false);
  });

  it('rotates to a secret derived from the one presented, so a retry of the same refresh is answered alike', () => {
    const issued = newRefreshSecret(SID, SECRET).secret;
    const rotated = nextRefreshSecret(SID, issued, SECRET);
    expect(rotated).toEqual(nextRefreshSecret(SID, issued, SECRET));
    expect(rotated.secret).not.toBe(issued);
    expect(rotated.secret).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(nextRefreshSecret(randomUUID(), issued, SECRET).secret).not.toBe(rotated.secret);
  });
});

describe('the address a session row keeps', () => {
  it('is the client address as inet takes it, or none', () => {
    expect(storedAddressOf('198.18.0.7')).toBe('198.18.0.7');
    expect(storedAddressOf('2001:db8::1')).toBe('2001:db8::1');
    expect(storedAddressOf('fe80::1%lo0')).toBe('fe80::1');
    expect(storedAddressOf('fe80::1%25eth0')).toBe('fe80::1');
    expect(storedAddressOf('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(storedAddressOf('::FFFF:198.18.0.7')).toBe('198.18.0.7');
    expect(storedAddressOf('::ffff:7f00:1')).toBe('::ffff:7f00:1');
    expect(storedAddressOf('not an address')).toBeNull();
    expect(storedAddressOf('%lo0')).toBeNull();
    expect(storedAddressOf('')).toBeNull();
    expect(storedAddressOf(undefined)).toBeNull();
  });
});

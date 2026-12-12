import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { SignJWT, createRemoteJWKSet, exportJWK, generateKeyPair, type JWK, type KeyLike } from 'jose';

import type { SignInProviderConfig } from '../../config/sign-in-providers';
import {
  type ConnectorFlow,
  OidcRejectedError,
  OidcStaleSignInError,
  OidcUnavailableError,
} from './identity-connector';
import { OidcRelyingParty, parseDiscovery } from './oidc-relying-party';

const ISSUER = 'https://login.example.com/';

const document = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  issuer: ISSUER,
  authorization_endpoint: 'https://login.example.com/authorize',
  token_endpoint: 'https://login.example.com/token',
  jwks_uri: 'https://login.example.com/keys',
  ...over,
});

describe('parseDiscovery', () => {
  it('takes the endpoints, defaults to Basic client auth and every accepted algorithm when nothing narrows them', () => {
    expect(parseDiscovery(document(), ISSUER, true)).toEqual({
      authorizationEndpoint: 'https://login.example.com/authorize',
      tokenEndpoint: 'https://login.example.com/token',
      jwksUri: 'https://login.example.com/keys',
      userinfoEndpoint: null,
      algorithms: ['RS256', 'PS256', 'ES256'],
      clientAuth: 'client_secret_basic',
      issParameter: false,
      promptLogin: false,
    });
  });

  it('reads prompt=login as supported only when the provider lists it among its prompt values', () => {
    const listed = (values: unknown) =>
      parseDiscovery(document({ prompt_values_supported: values }), ISSUER, true).promptLogin;
    expect([listed(['none', 'login']), listed(['none', 'consent']), listed('login')]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('narrows the algorithms to the ones the provider lists, and uses client_secret_post only when it lists nothing else', () => {
    const parsed = parseDiscovery(
      document({
        id_token_signing_alg_values_supported: ['ES256', 'HS256', 'none'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'private_key_jwt'],
      }),
      ISSUER,
      true,
    );
    expect(parsed.algorithms).toEqual(['ES256']);
    expect(parsed.clientAuth).toBe('client_secret_post');
  });

  it('in production refuses a plain-http endpoint unless it reaches only this machine', () => {
    const plain = document({ token_endpoint: 'http://login.example.com/token' });
    expect(() => parseDiscovery(plain, ISSUER, true)).toThrow(
      new OidcUnavailableError(
        "the discovery document's token_endpoint is plain http, which production refuses",
      ),
    );
    expect(() => parseDiscovery(plain, ISSUER, false)).not.toThrow();
    for (const local of [
      'http://127.0.0.1:9000/token',
      'http://localhost:9000/token',
      'http://[::1]:9000/token',
    ]) {
      expect(() => parseDiscovery(document({ token_endpoint: local }), ISSUER, true)).not.toThrow();
    }
  });

  it('refuses a userinfo endpoint that is not a URL, rather than ignoring it', () => {
    expect(() => parseDiscovery(document({ userinfo_endpoint: 'ftp://x' }), ISSUER, false)).toThrow(
      /userinfo_endpoint is missing or not an http\(s\) URL/,
    );
  });
});

describe('the OIDC_* door when OIDC_ISSUER is Google', () => {
  const CLIENT_ID = 'sarati';
  let server: Server;
  let base = '';
  let key: KeyLike;
  let jwk: JWK;
  let nextToken = '';

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    key = pair.privateKey;
    jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url === '/keys' ? { keys: [jwk] } : { id_token: nextToken }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const partyAt = (issuer: string): OidcRelyingParty => {
    const provider: SignInProviderConfig = {
      id: 'oidc',
      issuerKey: issuer,
      clientId: CLIENT_ID,
      clientSecret: 'oidc-secret',
      endpoint: issuer,
      apiUrl: '',
    };
    const party = new OidcRelyingParty(provider, 'https://sarati.example.com/auth/oidc/callback', true);
    jest.spyOn(party, 'discovery').mockResolvedValue({
      authorizationEndpoint: `${issuer}/authorize`,
      tokenEndpoint: `${base}/token`,
      jwksUri: `${base}/keys`,
      userinfoEndpoint: null,
      algorithms: ['RS256'],
      clientAuth: 'client_secret_basic',
      issParameter: true,
      promptLogin: true,
      keys: createRemoteJWKSet(new URL(`${base}/keys`)),
    });
    return party;
  };

  const flow: ConnectorFlow = {
    state: 'state',
    nonce: 'nonce',
    codeVerifier: 'v'.repeat(43),
    reauthenticate: true,
    chooseAccount: false,
    startedAt: new Date(),
  };

  // No auth_time: Google documents no way to ask it to sign the person in again.
  const idTokenFrom = (iss: string): Promise<string> =>
    new SignJWT({ nonce: flow.nonce, email: 'ada@example.com', email_verified: true })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(iss)
      .setAudience(CLIENT_ID)
      .setSubject('ada-sub')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);

  it('lets the person pick the account to connect or confirm with, never asking Google for a fresh sign-in it does not offer', async () => {
    const google = new URL(await partyAt('https://accounts.google.com').authorizeUrl(flow));
    expect([google.searchParams.get('prompt'), google.searchParams.has('max_age')]).toEqual([
      'select_account',
      false,
    ]);
    const directory = new URL(await partyAt('https://login.example.com').authorizeUrl(flow));
    expect([directory.searchParams.get('prompt'), directory.searchParams.get('max_age')]).toEqual([
      'login',
      '0',
    ]);
  });

  it('takes an answer and an ID token naming Google in either form, with no sign-in time, where a directory must show one', async () => {
    for (const iss of ['https://accounts.google.com', 'accounts.google.com']) {
      nextToken = await idTokenFrom(iss);
      await expect(
        partyAt('https://accounts.google.com').redeem({ code: 'c', iss }, flow),
      ).resolves.toMatchObject({
        subject: 'ada-sub',
        verifiedEmails: ['ada@example.com'],
      });
    }
    nextToken = await idTokenFrom('https://login.example.com');
    await expect(
      partyAt('https://login.example.com').redeem({ code: 'c', iss: 'https://login.example.com' }, flow),
    ).rejects.toBeInstanceOf(OidcStaleSignInError);
    await expect(
      partyAt('https://login.example.com').redeem({ code: 'c', iss: 'login.example.com' }, flow),
    ).rejects.toBeInstanceOf(OidcRejectedError);
  });
});

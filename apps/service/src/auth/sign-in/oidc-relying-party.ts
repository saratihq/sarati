import { timingSafeEqual } from 'node:crypto';

import { redactSecrets } from '@sarati/actions-sdk';
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTPayload } from 'jose';

import { where } from '../../common/bounded-request';
import { errorMessage } from '../../common/error-message';
import { isRecord } from '../../common/json-util';
import { pkceChallenge } from '../../common/pkce';
import { cutText } from '../../common/whole-json';
import { isLoopbackHost } from '../../config/env.config';
import { isGoogleIssuer, type SignInProviderConfig } from '../../config/sign-in-providers';
import {
  type ConnectorFlow,
  type IdentityConnector,
  type IdpClaims,
  OidcRejectedError,
  OidcStaleSignInError,
  OidcUnavailableError,
  providerCall,
} from './identity-connector';

const DISCOVERY_TTL_MS = 60 * 60_000;
const ID_TOKEN_ALGORITHMS = ['RS256', 'PS256', 'ES256'];
const CLOCK_TOLERANCE_SECONDS = 60;
const MAX_ID_TOKEN_AGE = '10m';
const SCOPE = 'openid email profile';

/** What the provider's discovery document says, checked. */
export interface OidcDiscovery {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  algorithms: string[];
  clientAuth: 'client_secret_basic' | 'client_secret_post';
  /** RFC 9207: the provider names itself in every authorization response. */
  issParameter: boolean;
  /** `prompt=login` is among the prompt values the provider lists. */
  promptLogin: boolean;
}

/** A discovery document with the provider's keys behind its jwks_uri. */
export type LoadedDiscovery = OidcDiscovery & { keys: Jwks };

/** How a provider shows a sign-in was made for one flow: a directory signs the person in again and says when, Google only lets them pick the account. */
type Freshness = 'max_age' | 'select_account';

type Profile = Omit<IdpClaims, 'subject' | 'verifiedEmails'>;

type Jwks = ReturnType<typeof createRemoteJWKSet>;

function formEncode(value: string): string {
  return new URLSearchParams([['v', value]]).toString().slice(2);
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Check a discovery document against the configured issuer; refuses rather than downgrading any of it. */
export function parseDiscovery(doc: unknown, issuer: string, production: boolean): OidcDiscovery {
  if (!isRecord(doc)) throw new OidcUnavailableError('the discovery document is not a JSON object');
  if (doc.issuer !== issuer) {
    throw new OidcUnavailableError(
      `the discovery document names issuer ${JSON.stringify(doc.issuer)}, not OIDC_ISSUER ${JSON.stringify(issuer)} — they must match exactly, trailing slash included`,
    );
  }
  const endpoint = (field: string, required: boolean): string | null => {
    const value = doc[field];
    if (value === undefined && !required) return null;
    let parsed: URL | null = null;
    try {
      parsed = typeof value === 'string' ? new URL(value) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
      throw new OidcUnavailableError(`the discovery document's ${field} is missing or not an http(s) URL`);
    }
    if (production && parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
      throw new OidcUnavailableError(
        `the discovery document's ${field} is plain http, which production refuses`,
      );
    }
    return parsed.href;
  };

  const challenge = doc.code_challenge_methods_supported;
  if (Array.isArray(challenge) && !challenge.includes('S256')) {
    throw new OidcUnavailableError(
      'the provider does not support PKCE S256 (code_challenge_methods_supported)',
    );
  }
  const listed = doc.id_token_signing_alg_values_supported;
  const algorithms = Array.isArray(listed)
    ? ID_TOKEN_ALGORITHMS.filter((alg) => listed.includes(alg))
    : ID_TOKEN_ALGORITHMS;
  if (algorithms.length === 0) {
    throw new OidcUnavailableError(
      `the provider signs ID tokens with none of ${ID_TOKEN_ALGORITHMS.join(', ')} (id_token_signing_alg_values_supported)`,
    );
  }
  const auth = doc.token_endpoint_auth_methods_supported;
  let clientAuth: OidcDiscovery['clientAuth'] = 'client_secret_basic';
  if (Array.isArray(auth) && !auth.includes('client_secret_basic')) {
    if (!auth.includes('client_secret_post')) {
      throw new OidcUnavailableError(
        'the provider accepts neither client_secret_basic nor client_secret_post (token_endpoint_auth_methods_supported)',
      );
    }
    clientAuth = 'client_secret_post';
  }
  return {
    authorizationEndpoint: endpoint('authorization_endpoint', true)!,
    tokenEndpoint: endpoint('token_endpoint', true)!,
    jwksUri: endpoint('jwks_uri', true)!,
    userinfoEndpoint: endpoint('userinfo_endpoint', false),
    algorithms,
    clientAuth,
    issParameter: doc.authorization_response_iss_parameter_supported === true,
    promptLogin: Array.isArray(doc.prompt_values_supported) && doc.prompt_values_supported.includes('login'),
  };
}

function profileOf(claims: Record<string, unknown>): Profile {
  return {
    email: typeof claims.email === 'string' ? claims.email : null,
    emailVerified: claims.email_verified === true,
    name: typeof claims.name === 'string' ? claims.name : null,
    preferredUsername: typeof claims.preferred_username === 'string' ? claims.preferred_username : null,
  };
}

// Their verification failures are the provider's keys being unreachable, not its token being bad.
function jwksUnreachable(err: unknown): boolean {
  if (err instanceof joseErrors.JWKSTimeout || err instanceof joseErrors.JWKSInvalid) return true;
  if (!(err instanceof joseErrors.JOSEError)) return true;
  return err.code === 'ERR_JOSE_GENERIC' && /JSON Web Key Set/.test(err.message);
}

function idTokenRefusal(err: unknown): string {
  if (err instanceof joseErrors.JWTExpired && err.claim === 'iat') {
    return `the ID token was issued too long ago (iat) — check this machine's clock against the provider's: ${err.message}`;
  }
  if (err instanceof joseErrors.JWTExpired) {
    return `the ID token has expired (exp) — if it was just issued, check this machine's clock against the provider's: ${err.message}`;
  }
  if (err instanceof joseErrors.JWTClaimValidationFailed && ['iat', 'nbf'].includes(err.claim)) {
    return `the ID token's ${err.claim} is out of range — check this machine's clock against the provider's: ${err.message}`;
  }
  return `the ID token failed verification: ${errorMessage(err)}`;
}

// OIDC Core 3.1.2.1: a request carrying max_age obliges the provider to return auth_time.
function assertSignedInSince(payload: JWTPayload, since: Date): void {
  const authTime = payload.auth_time;
  if (typeof authTime !== 'number' || !Number.isFinite(authTime)) {
    throw new OidcStaleSignInError('the ID token carries no auth_time, though max_age=0 asked for one');
  }
  if (authTime < Math.floor(since.getTime() / 1000) - CLOCK_TOLERANCE_SECONDS) {
    throw new OidcStaleSignInError(
      `the provider signed the person in at ${new Date(authTime * 1000).toISOString()}, before Sarati asked it to sign them in again (auth_time) — it reused an earlier sign-in`,
    );
  }
}

/** The confidential relying party for ONE OpenID provider, the `oidc` door's or Google; its calls reach operator configuration, so they bypass the step SSRF guard. */
export class OidcRelyingParty implements IdentityConnector {
  private cached: { discovery: LoadedDiscovery; fetchedAt: number } | null = null;
  /** The `iss` values its ID tokens and authorization responses may carry: Google's come in two forms. */
  private readonly acceptIssuers: readonly string[];
  private readonly freshness: Freshness;

  constructor(
    readonly provider: SignInProviderConfig,
    private readonly redirectUri: string,
    private readonly production: boolean,
  ) {
    const google = provider.id === 'google' || isGoogleIssuer(provider.endpoint);
    this.acceptIssuers = google ? [provider.endpoint, new URL(provider.endpoint).host] : [provider.endpoint];
    this.freshness = google ? 'select_account' : 'max_age';
  }

  /** The checked discovery document, cached for an hour; a failure is never cached. */
  async discovery(): Promise<LoadedDiscovery> {
    if (this.cached && Date.now() - this.cached.fetchedAt < DISCOVERY_TTL_MS) return this.cached.discovery;
    this.cached = null;
    const issuer = this.provider.endpoint;
    const url = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const answer = await providerCall(url, { method: 'GET', headers: { accept: 'application/json' } });
    if (answer.status !== 200) {
      throw new OidcUnavailableError(`${where(url)} answered ${answer.status}, not the discovery document`);
    }
    const parsed = parseDiscovery(answer.json, issuer, this.production);
    const discovery = {
      ...parsed,
      keys: createRemoteJWKSet(new URL(parsed.jwksUri), { timeoutDuration: 5_000 }),
    };
    this.cached = { discovery, fetchedAt: Date.now() };
    return discovery;
  }

  /** Drop the cached discovery, so the next sign-in fetches it afresh. */
  forget(): void {
    this.cached = null;
  }

  /** The authorization request; a flow that must reauthenticate asks a directory to sign the person in again, and Google to let them pick the account. */
  async authorizeUrl(flow: ConnectorFlow): Promise<string> {
    const discovery = await this.discovery();
    const url = new URL(discovery.authorizationEndpoint);
    const params: Record<string, string> = {
      response_type: 'code',
      client_id: this.provider.clientId,
      redirect_uri: this.redirectUri,
      scope: SCOPE,
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: pkceChallenge(flow.codeVerifier),
      code_challenge_method: 'S256',
      ...this.freshnessParams(discovery, flow),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.toString();
  }

  private freshnessParams(discovery: OidcDiscovery, flow: ConnectorFlow): Record<string, string> {
    if (this.freshness === 'select_account') {
      return flow.reauthenticate || flow.chooseAccount ? { prompt: 'select_account' } : {};
    }
    if (!flow.reauthenticate) return {};
    return discovery.promptLogin ? { max_age: '0', prompt: 'login' } : { max_age: '0' };
  }

  /** Redeem the provider's answer for a verified identity: its RFC 9207 issuer, the token exchange, the ID token's every check, and UserInfo when the email was held back; a directory's ID token for a flow that must reauthenticate must show a sign-in no earlier than the flow. */
  async redeem(answer: { code: string; iss?: string }, flow: ConnectorFlow): Promise<IdpClaims> {
    try {
      const discovery = await this.discovery();
      this.assertIssuer(discovery, answer.iss);
      const tokens = await this.exchange(discovery, { code: answer.code, codeVerifier: flow.codeVerifier });
      const payload = await this.verifyIdToken(discovery, tokens.idToken, flow.nonce);
      if (flow.reauthenticate && this.freshness === 'max_age') assertSignedInSince(payload, flow.startedAt);
      const subject = payload.sub as string;
      const fromToken = profileOf(payload);
      const profile =
        fromToken.email !== null || !discovery.userinfoEndpoint || !tokens.accessToken
          ? fromToken
          : await this.fromUserinfo(discovery.userinfoEndpoint, tokens.accessToken, subject, fromToken);
      return {
        subject,
        ...profile,
        verifiedEmails: profile.emailVerified && profile.email ? [profile.email] : [],
      };
    } catch (err) {
      if (err instanceof OidcUnavailableError) this.forget();
      throw err;
    }
  }

  private assertIssuer(discovery: OidcDiscovery, iss: string | undefined): void {
    if (iss === undefined) {
      if (discovery.issParameter) {
        throw new OidcRejectedError(
          'the authorization response carries no iss, though the provider advertises it (RFC 9207)',
        );
      }
      return;
    }
    if (!this.acceptIssuers.includes(iss)) {
      throw new OidcRejectedError(
        `the authorization response names issuer ${JSON.stringify(iss)}, not ${this.provider.id === 'oidc' ? 'OIDC_ISSUER' : this.provider.endpoint} — a mix-up`,
      );
    }
  }

  private async fromUserinfo(
    endpoint: string,
    accessToken: string,
    subject: string,
    fromToken: Profile,
  ): Promise<Profile> {
    const fromUserinfo = await this.userinfo(endpoint, accessToken, subject);
    return {
      email: fromUserinfo.email,
      emailVerified: fromUserinfo.emailVerified,
      name: fromToken.name ?? fromUserinfo.name,
      preferredUsername: fromToken.preferredUsername ?? fromUserinfo.preferredUsername,
    };
  }

  private async exchange(
    discovery: OidcDiscovery,
    flow: { code: string; codeVerifier: string },
  ): Promise<{ idToken: string; accessToken: string | null }> {
    const { clientId: id, clientSecret: secret } = this.provider;
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: flow.code,
      redirect_uri: this.redirectUri,
      code_verifier: flow.codeVerifier,
    });
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    };
    if (discovery.clientAuth === 'client_secret_post') {
      form.set('client_id', id);
      form.set('client_secret', secret);
    } else {
      headers.authorization = `Basic ${Buffer.from(`${formEncode(id)}:${formEncode(secret)}`).toString('base64')}`;
    }
    const answer = await providerCall(discovery.tokenEndpoint, {
      method: 'POST',
      headers,
      body: form.toString(),
    });
    if (answer.status === 400 || answer.status === 401) {
      const said =
        isRecord(answer.json) && typeof answer.json.error === 'string'
          ? answer.json.error
          : '(no error code)';
      throw new OidcRejectedError(
        `the token endpoint refused the code (${answer.status}): ${cutText(redactSecrets(said), 200)}`,
      );
    }
    if (answer.status !== 200) {
      throw new OidcUnavailableError(
        `${where(discovery.tokenEndpoint)} answered ${answer.status} to the code exchange`,
      );
    }
    const body = answer.json;
    if (!isRecord(body) || typeof body.id_token !== 'string' || !body.id_token) {
      throw new OidcUnavailableError(`${where(discovery.tokenEndpoint)} answered without an ID token`);
    }
    return {
      idToken: body.id_token,
      accessToken: typeof body.access_token === 'string' && body.access_token ? body.access_token : null,
    };
  }

  private async verifyIdToken(
    discovery: LoadedDiscovery,
    idToken: string,
    nonce: string,
  ): Promise<JWTPayload> {
    const clientId = this.provider.clientId;
    let verified: Awaited<ReturnType<typeof jwtVerify>>;
    try {
      verified = await jwtVerify(idToken, discovery.keys, {
        issuer: [...this.acceptIssuers],
        audience: clientId,
        algorithms: discovery.algorithms,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        maxTokenAge: MAX_ID_TOKEN_AGE,
        requiredClaims: ['exp', 'iat', 'sub', 'nonce'],
      });
    } catch (err) {
      if (jwksUnreachable(err)) {
        throw new OidcUnavailableError(
          `the provider's keys (jwks_uri) could not be read: ${errorMessage(err)}`,
        );
      }
      throw new OidcRejectedError(idTokenRefusal(err));
    }
    const { payload, protectedHeader } = verified;
    const typ = protectedHeader.typ?.toLowerCase().replace(/^application\//, '');
    if (typ === 'at+jwt') throw new OidcRejectedError('the ID token is an access token (typ at+jwt)');
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (audiences.length > 1 && payload.azp === undefined) {
      throw new OidcRejectedError('the ID token names several audiences and no authorized party (azp)');
    }
    if (payload.azp !== undefined && payload.azp !== clientId) {
      throw new OidcRejectedError('the ID token was issued to another client (azp)');
    }
    if (typeof payload.nonce !== 'string' || !sameText(payload.nonce, nonce)) {
      throw new OidcRejectedError('the ID token answers another sign-in (nonce)');
    }
    const subject = payload.sub;
    if (
      typeof subject !== 'string' ||
      subject.length === 0 ||
      subject.length > 255 ||
      /\p{Cc}/u.test(subject)
    ) {
      throw new OidcRejectedError('the ID token names no usable subject (sub)');
    }
    return payload;
  }

  private async userinfo(endpoint: string, accessToken: string, subject: string): Promise<Profile> {
    const answer = await providerCall(endpoint, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` },
    });
    if (answer.status === 401 || answer.status === 403) {
      throw new OidcRejectedError(`the UserInfo endpoint refused the access token (${answer.status})`);
    }
    if (answer.status !== 200) throw new OidcUnavailableError(`${where(endpoint)} answered ${answer.status}`);
    if (!isRecord(answer.json)) return profileOf({});
    if (answer.json.sub !== subject) {
      throw new OidcRejectedError('the UserInfo endpoint answered for another subject (sub)');
    }
    return profileOf(answer.json);
  }
}

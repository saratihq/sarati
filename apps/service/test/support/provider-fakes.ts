import { createHash, randomBytes } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, type JWK, type KeyLike, SignJWT } from 'jose';

/** One request a fake received, as it arrived. */
export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: string;
}

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

interface Pending {
  login: string;
  redirectUri: string;
  codeChallenge: string;
  nonce: string | null;
}

const json = (body: unknown, status = 200): Reply => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A provider on 127.0.0.1: an authorize endpoint that sends a browser back with a single-use code, which redeems only with its PKCE verifier and redirect URI. */
abstract class LoopbackProvider<Account> {
  readonly requests: FakeRequest[] = [];
  readonly accounts = new Map<string, Account>();
  base = '';
  private readonly codes = new Map<string, Pending>();
  private server: Server | null = null;

  abstract readonly clientId: string;
  abstract readonly clientSecret: string;

  async start(port = 0): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  /** The requests made to `path`, in order. */
  sent(path: string): FakeRequest[] {
    return this.requests.filter((r) => r.path === path);
  }

  /** What a browser that picks `login` at the authorize page is sent back with. */
  async authorize(authorizeUrl: string, login: string): Promise<URLSearchParams> {
    const url = new URL(authorizeUrl);
    url.searchParams.set('login', login);
    const res = await fetch(url, { redirect: 'manual' });
    const location = res.headers.get('location');
    if (res.status !== 302 || !location) throw new Error(`the authorize page answered ${res.status}`);
    return new URL(location).searchParams;
  }

  protected abstract route(req: FakeRequest): Reply | Promise<Reply>;

  /** Who the authorize page offers to sign in as. */
  protected abstract logins(): string[];

  /** The authorize endpoint: with `login`, a 302 back to the client with a code; without, a page to pick one. */
  protected authorizePage(req: FakeRequest, extra: (state: string) => Record<string, string>): Reply {
    const q = req.query;
    if (q.get('client_id') !== this.clientId || q.get('code_challenge_method') !== 'S256') {
      return { status: 400, body: 'unknown client, or no S256 code challenge' };
    }
    const login = q.get('login');
    if (!login) {
      const links = this.logins().map((name) => {
        const pick = new URLSearchParams(q);
        pick.set('login', name);
        return `<li><a href="${escapeHtml(`${req.path}?${pick.toString()}`)}">${escapeHtml(name)}</a></li>`;
      });
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!doctype html><title>Choose an account</title><h1>Choose an account</h1><ul>${links.join('')}</ul>`,
      };
    }
    if (!this.accounts.has(login)) return { status: 400, body: 'no such account' };
    const code = randomBytes(16).toString('hex');
    this.codes.set(code, {
      login,
      redirectUri: q.get('redirect_uri') ?? '',
      codeChallenge: q.get('code_challenge') ?? '',
      nonce: q.get('nonce'),
    });
    const back = new URL(q.get('redirect_uri') ?? '');
    const state = q.get('state') ?? '';
    for (const [key, value] of Object.entries({ code, state, ...extra(state) }))
      back.searchParams.set(key, value);
    return { status: 302, headers: { location: back.toString() } };
  }

  /** Spend `code` once: the pending sign-in it names, when the verifier and redirect URI match how it began. */
  protected redeemCode(form: URLSearchParams): Pending | null {
    const code = form.get('code') ?? '';
    const pending = this.codes.get(code);
    this.codes.delete(code);
    if (!pending || pending.redirectUri !== form.get('redirect_uri')) return null;
    const challenge = createHash('sha256')
      .update(form.get('code_verifier') ?? '')
      .digest('base64url');
    return challenge === pending.codeChallenge ? pending : null;
  }

  /** The client credentials a token request carries, by Basic auth or in its form. */
  protected clientOf(req: FakeRequest, form: URLSearchParams): { id: string; secret: string } {
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (basic) {
      const [id, secret] = Buffer.from(basic, 'base64').toString('utf8').split(':').map(decodeURIComponent);
      return { id: id ?? '', secret: secret ?? '' };
    }
    return { id: form.get('client_id') ?? '', secret: form.get('client_secret') ?? '' };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? '/', this.base);
    const recorded: FakeRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    this.requests.push(recorded);
    const reply = await this.route(recorded);
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  }
}

/** A Google account the fake signs in as; `iss` is what its ID tokens name as their issuer, the fake's URL unless set. */
export interface GoogleAccount {
  sub: string;
  email: string;
  email_verified: boolean;
  name: string;
  iss?: string;
}

/** Google as the service sees it, on 127.0.0.1: discovery, keys, an authorize page that names itself in `iss`, and a token endpoint answering real RS256 ID tokens from a local key. */
export class GoogleFake extends LoopbackProvider<GoogleAccount> {
  readonly clientId = 'sarati-e2e.apps.googleusercontent.example';
  readonly clientSecret = 'google-fake-client-secret';
  private privateKey!: KeyLike;
  private publicJwk!: JWK;

  /** The issuer the fake discovers as, which `AUTH_GOOGLE_ISSUER` points at. */
  get issuer(): string {
    return this.base;
  }

  /** The issuer without its scheme, as Google's older ID tokens name it. */
  get bareIssuer(): string {
    return new URL(this.base).host;
  }

  override async start(port = 0): Promise<void> {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    this.privateKey = privateKey;
    this.publicJwk = { ...(await exportJWK(publicKey)), kid: 'google-fake', alg: 'RS256', use: 'sig' };
    await super.start(port);
  }

  /** Add an account the authorize page signs in as. */
  add(login: string, account: Partial<GoogleAccount> & { email: string }): GoogleAccount {
    const full: GoogleAccount = {
      sub: `1${randomBytes(9).readBigUInt64BE().toString().slice(0, 20)}`,
      email_verified: true,
      name: login,
      ...account,
    };
    this.accounts.set(login, full);
    return full;
  }

  protected logins(): string[] {
    return [...this.accounts.keys()];
  }

  protected route(req: FakeRequest): Reply | Promise<Reply> {
    switch (req.path) {
      case '/.well-known/openid-configuration':
        return json({
          issuer: this.issuer,
          authorization_endpoint: `${this.base}/o/oauth2/v2/auth`,
          token_endpoint: `${this.base}/token`,
          jwks_uri: `${this.base}/oauth2/v3/certs`,
          response_types_supported: ['code'],
          id_token_signing_alg_values_supported: ['RS256'],
          token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
          code_challenge_methods_supported: ['plain', 'S256'],
          authorization_response_iss_parameter_supported: true,
        });
      case '/oauth2/v3/certs':
        return json({ keys: [this.publicJwk] });
      case '/o/oauth2/v2/auth':
        return this.authorizePage(req, () => ({ iss: this.issuer, scope: req.query.get('scope') ?? '' }));
      case '/token':
        return this.token(req);
      default:
        return json({ error: 'not_found' }, 404);
    }
  }

  private async token(req: FakeRequest): Promise<Reply> {
    const form = new URLSearchParams(req.body);
    const client = this.clientOf(req, form);
    if (client.id !== this.clientId || client.secret !== this.clientSecret) {
      return json({ error: 'invalid_client' }, 401);
    }
    const pending = this.redeemCode(form);
    const account = pending ? this.accounts.get(pending.login) : undefined;
    if (!pending || !account) return json({ error: 'invalid_grant', error_description: 'Bad Request' }, 400);
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      email: account.email,
      email_verified: account.email_verified,
      name: account.name,
      nonce: pending.nonce,
      auth_time: now,
      azp: this.clientId,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'google-fake', typ: 'JWT' })
      .setIssuer(account.iss ?? this.issuer)
      .setAudience(this.clientId)
      .setSubject(account.sub)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(this.privateKey);
    return json({
      access_token: `ya29.${randomBytes(12).toString('hex')}`,
      token_type: 'Bearer',
      expires_in: 3599,
      id_token: idToken,
    });
  }
}

/** A GitHub account the fake signs in as. */
export interface GithubAccount {
  id: number;
  login: string;
  name: string | null;
  emails: { email: string; primary: boolean; verified: boolean; visibility: 'public' | 'private' | null }[];
}

/** GitHub's OAuth App web flow and the REST reads sign-in makes, on 127.0.0.1: `/login/oauth/*` at its base, the API under `/api`. */
export class GithubFake extends LoopbackProvider<GithubAccount> {
  readonly clientId = 'Ov23liE2eFakeGithubApp';
  readonly clientSecret = 'github-fake-client-secret';
  /** Tokens the revoke endpoint was asked to end. */
  readonly revoked: string[] = [];
  /** The refresh tokens sent beside access tokens, as GitHub sends them while the app expires its tokens. */
  readonly refreshTokens: string[] = [];
  /** An `error` the token endpoint answers with 200, as GitHub does, instead of a token. */
  tokenError: string | null = null;
  /** The scope a token is granted. */
  grantedScope = 'user:email';
  /** A status `/user/emails` answers with instead of the list. */
  emailsStatus: number | null = null;
  private readonly tokens = new Map<string, string>();
  private nextId = 4_000_001;

  get webUrl(): string {
    return this.base;
  }

  get apiUrl(): string {
    return `${this.base}/api`;
  }

  /** Add an account the authorize page signs in as, its primary address first. */
  add(login: string, emails: GithubAccount['emails'], name: string | null = login): GithubAccount {
    const account: GithubAccount = { id: this.nextId++, login, name, emails };
    this.accounts.set(login, account);
    return account;
  }

  /** Back to a well-behaved GitHub. */
  reset(): void {
    this.tokenError = null;
    this.grantedScope = 'user:email';
    this.emailsStatus = null;
  }

  protected logins(): string[] {
    return [...this.accounts.keys()];
  }

  protected route(req: FakeRequest): Reply {
    if (req.path === '/login/oauth/authorize') return this.authorizePage(req, () => ({}));
    if (req.path === '/login/oauth/access_token' && req.method === 'POST') return this.token(req);
    if (req.path === `/api/applications/${this.clientId}/token` && req.method === 'DELETE')
      return this.revoke(req);
    if (req.path === '/api/user' || req.path === '/api/user/emails') return this.read(req);
    return json({ message: 'Not Found' }, 404);
  }

  private token(req: FakeRequest): Reply {
    const form = new URLSearchParams(req.body);
    const client = this.clientOf(req, form);
    if (client.id !== this.clientId || client.secret !== this.clientSecret) {
      return json({
        error: 'incorrect_client_credentials',
        error_description: 'The client_id and/or client_secret passed are incorrect.',
      });
    }
    if (this.tokenError) return json({ error: this.tokenError, error_description: 'refused by the fake' });
    const pending = this.redeemCode(form);
    if (!pending)
      return json({
        error: 'bad_verification_code',
        error_description: 'The code passed is incorrect or expired.',
      });
    const token = `gho_${randomBytes(18).toString('hex')}`;
    this.tokens.set(token, pending.login);
    const refreshToken = `ghr_${randomBytes(38).toString('hex')}`;
    this.refreshTokens.push(refreshToken);
    return json({
      access_token: token,
      expires_in: 28800,
      refresh_token: refreshToken,
      refresh_token_expires_in: 15897600,
      token_type: 'bearer',
      scope: this.grantedScope,
    });
  }

  private read(req: FakeRequest): Reply {
    const login = this.tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    const account = login ? this.accounts.get(login) : undefined;
    if (!account) return json({ message: 'Bad credentials' }, 401);
    if (req.path === '/api/user')
      return json({ id: account.id, login: account.login, name: account.name, email: null });
    if (this.emailsStatus !== null)
      return json({ message: 'Resource not accessible by integration' }, this.emailsStatus);
    return json(account.emails);
  }

  private revoke(req: FakeRequest): Reply {
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (Buffer.from(basic, 'base64').toString('utf8') !== `${this.clientId}:${this.clientSecret}`) {
      return json({ message: 'Requires authentication' }, 401);
    }
    const token = (JSON.parse(req.body || '{}') as { access_token?: string }).access_token ?? '';
    if (!this.tokens.delete(token)) return json({ message: 'Not Found' }, 404);
    this.revoked.push(token);
    return { status: 204 };
  }
}

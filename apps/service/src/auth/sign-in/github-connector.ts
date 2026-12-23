import { Logger } from '@nestjs/common';
import { redactSecrets } from '@sarati/actions-sdk';

import { where } from '../../common/bounded-request';
import { errorMessage } from '../../common/error-message';
import { isRecord } from '../../common/json-util';
import { pkceChallenge } from '../../common/pkce';
import { cutText } from '../../common/whole-json';
import type { SignInProviderConfig } from '../../config/sign-in-providers';
import {
  type ConnectorFlow,
  EmailScopeMissingError,
  EmailUnconfirmedError,
  type IdentityConnector,
  type IdpClaims,
  OidcRejectedError,
  OidcUnavailableError,
  providerCall,
} from './identity-connector';

/** The REST API version every call names; GitHub answers without one as 2022-11-28. */
export const GITHUB_API_VERSION = '2026-03-10';

const SCOPE = 'user:email';
const NOREPLY = /@users\.noreply\.github\.com$/i;
const MAX_SUBJECT = 2 ** 53 - 1;

// GitHub answers a refused code exchange with 200 and an error body, so the body decides.
const UNAVAILABLE_CODES = new Set(['incorrect_client_credentials', 'redirect_uri_mismatch']);

interface GithubEmail {
  email: string;
  primary: boolean;
  verified: boolean;
}

function emailsOf(body: unknown): GithubEmail[] {
  if (!Array.isArray(body)) throw new OidcUnavailableError('GitHub listed the email addresses as no array');
  return body.flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.email === 'string'
      ? [{ email: entry.email, primary: entry.primary === true, verified: entry.verified === true }]
      : [],
  );
}

function grantedEmailScope(scope: unknown): boolean {
  if (typeof scope !== 'string') return false;
  return scope.split(/[,\s]+/).some((granted) => granted === SCOPE || granted === 'user');
}

/** Sign-in through a GitHub OAuth App — OAuth 2.0 without OpenID Connect: the account's numeric id is its subject, and only its verified primary address is its email. */
export class GithubConnector implements IdentityConnector {
  private readonly logger = new Logger(GithubConnector.name);

  constructor(
    readonly provider: SignInProviderConfig,
    private readonly redirectUri: string,
  ) {}

  authorizeUrl(flow: ConnectorFlow): Promise<string> {
    const url = new URL(`${this.provider.endpoint}/login/oauth/authorize`);
    const params: Record<string, string> = {
      client_id: this.provider.clientId,
      redirect_uri: this.redirectUri,
      scope: SCOPE,
      state: flow.state,
      code_challenge: pkceChallenge(flow.codeVerifier),
      code_challenge_method: 'S256',
      ...(flow.reauthenticate || flow.chooseAccount ? { prompt: 'select_account' } : {}),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return Promise.resolve(url.toString());
  }

  /** Exchange the code, read who the token belongs to, then revoke the token: it is never stored. */
  async redeem(answer: { code: string; iss?: string }, flow: ConnectorFlow): Promise<IdpClaims> {
    if (answer.iss !== undefined) {
      throw new OidcRejectedError(
        `the authorization response names issuer ${JSON.stringify(answer.iss)}, though GitHub names none — a mix-up`,
      );
    }
    const granted = await this.exchange(answer.code, flow.codeVerifier);
    try {
      if (!grantedEmailScope(granted.scope)) {
        throw new EmailScopeMissingError(
          `GitHub granted ${JSON.stringify(granted.scope ?? '')}, not ${SCOPE}`,
        );
      }
      return await this.identity(granted.token);
    } finally {
      await this.revoke(granted.token);
    }
  }

  private async exchange(code: string, codeVerifier: string): Promise<{ token: string; scope: unknown }> {
    const url = `${this.provider.endpoint}/login/oauth/access_token`;
    const answer = await providerCall(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.provider.clientId,
        client_secret: this.provider.clientSecret,
        code,
        redirect_uri: this.redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
    });
    const body = isRecord(answer.json) ? answer.json : {};
    if (typeof body.error === 'string') throw this.exchangeRefusal(body.error);
    if (answer.status !== 200 || typeof body.access_token !== 'string' || !body.access_token) {
      throw new OidcUnavailableError(`${where(url)} answered ${answer.status} without an access token`);
    }
    return { token: body.access_token, scope: body.scope };
  }

  private exchangeRefusal(code: string): Error {
    const said = cutText(redactSecrets(code), 100);
    if (UNAVAILABLE_CODES.has(code)) {
      return new OidcUnavailableError(
        `GitHub refused this OAuth App (${said}) — check AUTH_GITHUB_CLIENT_ID, AUTH_GITHUB_CLIENT_SECRET and the app's callback URL, ${this.redirectUri}`,
      );
    }
    if (code === 'unverified_user_email') {
      return new EmailUnconfirmedError('GitHub holds no verified email address for the account');
    }
    return new OidcRejectedError(`GitHub refused the code: ${said}`);
  }

  private async identity(token: string): Promise<IdpClaims> {
    const user = await this.read('/user', token);
    const id = isRecord(user) ? user.id : undefined;
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || id > MAX_SUBJECT) {
      throw new OidcUnavailableError('GitHub answered /user without a usable numeric id');
    }
    const emails = emailsOf(await this.read('/user/emails?per_page=100', token));
    const primary = emails.find((e) => e.primary && e.verified);
    if (!primary) throw new EmailUnconfirmedError('the GitHub account has no verified primary email address');
    const others = emails.filter((e) => e.verified && e !== primary && !NOREPLY.test(e.email));
    const profile = user as Record<string, unknown>;
    return {
      subject: String(id),
      email: primary.email,
      emailVerified: true,
      verifiedEmails: [primary.email, ...others.map((e) => e.email)],
      name: typeof profile.name === 'string' ? profile.name : null,
      preferredUsername: typeof profile.login === 'string' ? profile.login : null,
    };
  }

  private async read(path: string, token: string): Promise<unknown> {
    const url = `${this.provider.apiUrl}${path}`;
    const answer = await providerCall(url, { method: 'GET', headers: this.apiHeaders(`Bearer ${token}`) });
    if (answer.status === 200) return answer.json;
    if (answer.status === 401) throw new OidcRejectedError(`${where(url)} refused the access token (401)`);
    if (path.startsWith('/user/emails') && (answer.status === 403 || answer.status === 404)) {
      throw new EmailScopeMissingError(
        `${where(url)} answered ${answer.status}: the token cannot read addresses`,
      );
    }
    throw new OidcUnavailableError(`${where(url)} answered ${answer.status}`);
  }

  private async revoke(token: string): Promise<void> {
    const { clientId, clientSecret, apiUrl } = this.provider;
    const url = `${apiUrl}/applications/${encodeURIComponent(clientId)}/token`;
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    try {
      const answer = await providerCall(url, {
        method: 'DELETE',
        headers: { ...this.apiHeaders(`Basic ${basic}`), 'content-type': 'application/json' },
        body: JSON.stringify({ access_token: token }),
      });
      if (answer.status !== 204)
        this.logger.warn(`GitHub did not revoke a sign-in's token: ${where(url)} answered ${answer.status}`);
    } catch (err) {
      this.logger.warn(`GitHub did not revoke a sign-in's token: ${errorMessage(err)}`);
    }
  }

  private apiHeaders(authorization: string): Record<string, string> {
    return {
      accept: 'application/vnd.github+json',
      authorization,
      'user-agent': 'Sarati',
      'x-github-api-version': GITHUB_API_VERSION,
    };
  }
}

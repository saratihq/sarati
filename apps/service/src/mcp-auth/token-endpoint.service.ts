import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { secretHash } from '../auth/stored-secret';
import type { EnvConfig } from '../config/env.config';
import { AgentGrantsService, type TokenAnswer } from './agent-grants.service';
import { ClientRefused } from './client-metadata-document';
import { OAuthClients, type TokenClient } from './oauth-clients.service';
import { OAuthError } from './oauth-error';
import { sameDigest } from './secrets';
import { agentSignIn, canonicalResource, type AgentSignInUrls } from './urls';

type Form = Record<string, string | undefined>;

const clientRefused = (why: string): OAuthError => new OAuthError('invalid_client', why, 401);

/** A form body as single values; a parameter sent twice is refused (RFC 6749 §3.2). */
export function formOf(body: unknown): Form {
  const form: Form = {};
  if (typeof body !== 'object' || body === null) return form;
  for (const [name, value] of Object.entries(body as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new OAuthError('invalid_request', `${name} must be sent once.`);
    form[name] = value;
  }
  return form;
}

function basicCredentials(authorization: string | undefined): { id: string; secret: string } | null {
  if (!authorization) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(authorization.trim());
  if (!match) throw clientRefused('Client authentication must be HTTP Basic, or the client_id in the body.');
  const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) throw clientRefused('The Basic credentials are malformed.');
  try {
    return {
      id: decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, ' ')),
      secret: decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, ' ')),
    };
  } catch {
    throw clientRefused('The Basic credentials are malformed.');
  }
}

/** The token and revocation endpoints: who the client is, then what it asks for. */
@Injectable()
export class TokenEndpoint {
  private readonly logger = new Logger(TokenEndpoint.name);

  constructor(
    private readonly clients: OAuthClients,
    private readonly grants: AgentGrantsService,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  /** Answers a token request: an authorization code or a refresh token for a new pair. */
  async exchange(authorization: string | undefined, body: unknown): Promise<TokenAnswer> {
    const urls = this.urls();
    const form = formOf(body);
    const client = await this.authenticate(authorization, form);
    const resource = this.resourceOf(form, urls);
    if (form.grant_type === 'authorization_code') {
      if (!form.code) throw new OAuthError('invalid_request', 'code is required.');
      return this.grants.redeemCode(client.clientId, {
        code: form.code,
        redirectUri: form.redirect_uri,
        codeVerifier: form.code_verifier,
        resource,
      });
    }
    if (form.grant_type === 'refresh_token') {
      if (!form.refresh_token) throw new OAuthError('invalid_request', 'refresh_token is required.');
      return this.grants.refresh(client.clientId, form.refresh_token, resource);
    }
    throw new OAuthError(
      form.grant_type ? 'unsupported_grant_type' : 'invalid_request',
      'grant_type must be authorization_code or refresh_token.',
    );
  }

  /** Answers a revocation request (RFC 7009): the agent the token belongs to is disconnected when this client holds it. */
  async revoke(authorization: string | undefined, body: unknown): Promise<void> {
    this.urls();
    const form = formOf(body);
    const client = await this.authenticate(authorization, form);
    if (!form.token) throw new OAuthError('invalid_request', 'token is required.');
    await this.grants.revokeToken(client.clientId, form.token);
  }

  private urls(): AgentSignInUrls {
    const signIn = agentSignIn(this.config.get('env', { infer: true }));
    if (!signIn.on) throw new OAuthError('temporarily_unavailable', signIn.why, 503);
    return signIn.urls;
  }

  private resourceOf(form: Form, urls: AgentSignInUrls): string {
    if (!form.resource) throw new OAuthError('invalid_target', `resource is required: ${urls.resource}`);
    if (canonicalResource(form.resource) !== urls.resource) {
      throw new OAuthError('invalid_target', `Tokens are issued only for ${urls.resource}`);
    }
    return urls.resource;
  }

  private async authenticate(authorization: string | undefined, form: Form): Promise<TokenClient> {
    const basic = basicCredentials(authorization);
    if (basic && form.client_secret !== undefined) {
      throw new OAuthError('invalid_request', 'Use one client authentication method, not two.');
    }
    if (basic && form.client_id !== undefined && form.client_id !== basic.id) {
      throw clientRefused('The client_id differs from the authenticated client.');
    }
    const clientId = basic?.id ?? form.client_id;
    let client: TokenClient;
    try {
      client = await this.clients.resolveForToken(clientId);
    } catch (err) {
      if (!(err instanceof ClientRefused)) throw err;
      this.logger.warn(`Agent sign-in refused a client at the token endpoint: ${err.message}`);
      throw clientRefused('The client is not one Sarati knows.');
    }
    const secret = basic?.secret ?? form.client_secret;
    if (
      client.secretHash ? !secret || !sameDigest(secretHash(secret), client.secretHash) : secret !== undefined
    ) {
      throw clientRefused('Client authentication failed.');
    }
    return client;
  }
}

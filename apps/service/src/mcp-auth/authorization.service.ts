import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../config/env.config';
import { AgentGrantsService } from './agent-grants.service';
import { authorizationResponse } from './authorization-response';
import { ClientRefused, type OAuthClient } from './client-metadata-document';
import { OAuthClients } from './oauth-clients.service';
import { isLoopbackRedirectUri, redirectUriFault, redirectUriRegistered } from './redirect-uris';
import { agentSignIn, canonicalResource, CONSENT_PAGE } from './urls';

const MAX_STATE_LENGTH = 2048;
const STATE = /^[\x20-\x7e]*$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const REPEATED = Symbol('repeated');

/** Why the consent page shows a problem instead of a request: nothing is sent to a client Sarati could not identify, nor to a web address it did not ask a person about. */
type Problem = 'unavailable' | 'client' | 'redirect' | 'request';

type Fault = { error: string; description: string };

function single(value: unknown): string | undefined | typeof REPEATED {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : REPEATED;
}

/** The state to send back: one the request sent once, as at most 2048 printable ASCII characters (RFC 6749 VSCHAR). */
function stateOf(query: Record<string, unknown>): string | null {
  const state = single(query.state);
  return typeof state === 'string' && state.length <= MAX_STATE_LENGTH && STATE.test(state) ? state : null;
}

function requestFault(query: Record<string, unknown>, resource: string): Fault | null {
  const read = (name: string) => single(query[name]);
  const names = ['response_type', 'code_challenge', 'code_challenge_method', 'resource', 'state', 'scope'];
  const repeated = names.find((name) => read(name) === REPEATED);
  if (repeated) return { error: 'invalid_request', description: `${repeated} must be sent once.` };
  const responseType = read('response_type');
  if (responseType === undefined)
    return { error: 'invalid_request', description: 'response_type is required.' };
  if (responseType !== 'code') {
    return { error: 'unsupported_response_type', description: 'Only the "code" response type is supported.' };
  }
  if (read('code_challenge_method') !== 'S256' || !CHALLENGE.test(String(read('code_challenge') ?? ''))) {
    return { error: 'invalid_request', description: 'PKCE is required, with code_challenge_method S256.' };
  }
  const asked = read('resource');
  if (asked === undefined)
    return { error: 'invalid_target', description: `resource is required: ${resource}` };
  if (canonicalResource(String(asked)) !== resource) {
    return { error: 'invalid_target', description: `Tokens are issued only for ${resource}` };
  }
  if (read('state') !== undefined && stateOf(query) === null) {
    return {
      error: 'invalid_request',
      description: `state must be at most ${MAX_STATE_LENGTH} printable ASCII characters.`,
    };
  }
  return null;
}

/** The authorization endpoint's answer: a request kept for a person to approve on the consent page, or a refusal sent where it is safe to send one. */
@Injectable()
export class AuthorizationService {
  private readonly logger = new Logger(AuthorizationService.name);

  constructor(
    private readonly clients: OAuthClients,
    private readonly grants: AgentGrantsService,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  /** Where an authorization request sends the browser. */
  async start(query: Record<string, unknown>): Promise<string> {
    const env = this.config.get('env', { infer: true });
    const signIn = agentSignIn(env);
    if (!signIn.on) return this.consentPage({ problem: 'unavailable' });
    const client = await this.client(single(query.client_id));
    if (!client) return this.consentPage({ problem: 'client' });
    const redirectUri = single(query.redirect_uri);
    if (
      typeof redirectUri !== 'string' ||
      redirectUriFault(redirectUri) !== null ||
      !redirectUriRegistered(client.redirectUris, redirectUri)
    ) {
      this.logger.warn(
        `Agent sign-in refused: a redirect_uri the client ${client.clientId} did not register`,
      );
      return this.consentPage({ problem: 'redirect' });
    }
    const { issuer, resource } = signIn.urls;
    const fault = requestFault(query, resource);
    if (fault) {
      this.logger.warn(`Agent sign-in refused a request from ${client.clientId}: ${fault.description}`);
      // Only a loopback address is sent the refusal unasked: anyone can register a web one (OAuth 2.1 §7.12.2).
      if (!isLoopbackRedirectUri(redirectUri)) return this.consentPage({ problem: 'request' });
      return authorizationResponse(redirectUri, issuer, {
        error: fault.error,
        error_description: fault.description,
        state: stateOf(query),
      });
    }
    const handle = await this.grants.openRequest({
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUri,
      state: stateOf(query),
      codeChallenge: String(query.code_challenge),
      resource,
    });
    return this.consentPage({ request: handle });
  }

  private async client(clientId: string | undefined | typeof REPEATED): Promise<OAuthClient | null> {
    try {
      return await this.clients.resolve(clientId === REPEATED ? undefined : clientId);
    } catch (err) {
      if (!(err instanceof ClientRefused)) throw err;
      this.logger.warn(`Agent sign-in refused a client: ${err.message}`);
      return null;
    }
  }

  private consentPage(params: { problem: Problem } | { request: string }): string {
    const base = this.config.get('env', { infer: true }).frontendUrl.replace(/\/+$/, '');
    return `${base}${CONSENT_PAGE}?${new URLSearchParams(params).toString()}`;
  }
}

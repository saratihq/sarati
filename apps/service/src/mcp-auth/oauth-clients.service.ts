import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { FetchLike } from '@sarati/actions-sdk';
import type { DataSource } from 'typeorm';

import { secretHash } from '../auth/stored-secret';
import { isRecord } from '../common/json-util';
import { isIdShape, newId, now } from '../database/ids';
import { rawQuery } from '../database/raw-query';
import {
  ClientRefused,
  displayName,
  fetchClientDocument,
  isDocumentClientId,
  MAX_CLIENT_METADATA_BYTES,
  type OAuthClient,
  publicDocumentFetch,
} from './client-metadata-document';
import { OAuthError } from './oauth-error';
import { MAX_REDIRECT_URIS, redirectUriFault } from './redirect-uris';
import { mintSecret, SECRET_PREFIX } from './secrets';

const CACHED_DOCUMENTS = 500;

/** Test-only fetch in place of {@link publicDocumentFetch}, so an e2e reaches its loopback document host without the operator allowlist. */
export const CLIENT_DOCUMENT_FETCH = Symbol('CLIENT_DOCUMENT_FETCH');

type AuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';
const AUTH_METHODS: readonly AuthMethod[] = ['none', 'client_secret_basic', 'client_secret_post'];
const GRANT_TYPES = ['authorization_code', 'refresh_token'];

/** Who a token request comes from: its client, and the secret that client must prove it holds, if any. */
export type TokenClient = Pick<OAuthClient, 'clientId' | 'secretHash'>;

/** What a Dynamic Client Registration answers (RFC 7591 §3.2.1). */
export interface RegisteredClient {
  client_id: string;
  client_id_issued_at: number;
  client_name?: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: ['code'];
  token_endpoint_auth_method: AuthMethod;
  client_secret?: string;
  client_secret_expires_at?: 0;
}

function list(body: Record<string, unknown>, field: string): string[] | null {
  const value = body[field];
  if (value === undefined) return null;
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new OAuthError('invalid_client_metadata', `${field} must be an array of strings`);
  }
  return value;
}

function redirectUrisOf(body: Record<string, unknown>): string[] {
  const uris = list(body, 'redirect_uris');
  if (!uris || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    throw new OAuthError('invalid_redirect_uri', `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs`);
  }
  const fault = uris.map(redirectUriFault).find((f) => f !== null);
  if (fault) throw new OAuthError('invalid_redirect_uri', fault);
  return [...new Set(uris)];
}

function authMethodOf(body: Record<string, unknown>): AuthMethod {
  const method = body.token_endpoint_auth_method ?? 'client_secret_basic';
  if (!AUTH_METHODS.includes(method as AuthMethod)) {
    throw new OAuthError(
      'invalid_client_metadata',
      `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(', ')}`,
    );
  }
  return method as AuthMethod;
}

function grantTypesOf(body: Record<string, unknown>): string[] {
  const grants = list(body, 'grant_types') ?? ['authorization_code'];
  if (!grants.includes('authorization_code') || grants.some((g) => !GRANT_TYPES.includes(g))) {
    throw new OAuthError(
      'invalid_client_metadata',
      'grant_types must include authorization_code and may add only refresh_token',
    );
  }
  const responses = list(body, 'response_types') ?? ['code'];
  if (responses.some((r) => r !== 'code')) {
    throw new OAuthError('invalid_client_metadata', 'response_types may only be ["code"]');
  }
  return [...new Set(grants)];
}

/** The agents Sarati can identify: one registered here (RFC 7591), or one named by its metadata document's URL. */
@Injectable()
export class OAuthClients {
  private readonly documents = new Map<string, { client: OAuthClient; keptUntil: number }>();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @Inject(CLIENT_DOCUMENT_FETCH) private readonly fetchImpl: FetchLike | undefined,
  ) {}

  /** The client `clientId` names, refused when Sarati cannot identify it. */
  resolve(clientId: unknown): Promise<OAuthClient> {
    return isDocumentClientId(clientId) ? this.document(clientId) : this.registered(clientId);
  }

  /** The client a token request names, a metadata document left unread: such a client has no secret to check, and every code and token is bound to the client it was issued to. */
  async resolveForToken(clientId: unknown): Promise<TokenClient> {
    return isDocumentClientId(clientId) ? { clientId, secretHash: null } : this.registered(clientId);
  }

  /** Registers a client from its metadata (RFC 7591), refused in that RFC's terms when the metadata cannot be honoured. */
  async register(body: unknown): Promise<RegisteredClient> {
    if (!isRecord(body)) throw new OAuthError('invalid_client_metadata', 'The body must be a JSON object');
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_CLIENT_METADATA_BYTES) {
      throw new OAuthError('invalid_client_metadata', 'The client metadata is larger than 5 KB');
    }
    const redirectUris = redirectUrisOf(body);
    const method = authMethodOf(body);
    const grantTypes = grantTypesOf(body);
    const clientName = displayName(body.client_name);
    const clientId = newId();
    const secret = method === 'none' ? null : mintSecret(SECRET_PREFIX.clientSecret);
    const issuedAt = now();
    await rawQuery(
      this.dataSource.manager,
      `INSERT INTO agent_oauth_clients (client_id, client_name, redirect_uris, secret_hash, created_at)
       VALUES ($1, $2, $3::json, $4, $5)`,
      [clientId, clientName, JSON.stringify(redirectUris), secret && secretHash(secret), issuedAt],
    );
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(issuedAt.getTime() / 1000),
      ...(clientName ? { client_name: clientName } : {}),
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: method,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 as const } : {}),
    };
  }

  private async registered(clientId: unknown): Promise<OAuthClient> {
    if (typeof clientId !== 'string' || !clientId) throw new ClientRefused('the request names no client_id');
    if (!isIdShape(clientId))
      throw new ClientRefused('its client_id is neither registered nor a metadata document URL');
    const [row] = await rawQuery<{
      client_name: string | null;
      redirect_uris: string[];
      secret_hash: string | null;
    }>(
      this.dataSource.manager,
      'SELECT client_name, redirect_uris, secret_hash FROM agent_oauth_clients WHERE client_id = $1',
      [clientId],
    );
    if (!row) throw new ClientRefused('its client_id is not registered here');
    return {
      clientId,
      clientName: row.client_name,
      redirectUris: row.redirect_uris,
      secretHash: row.secret_hash,
    };
  }

  private async document(clientId: string): Promise<OAuthClient> {
    const cached = this.documents.get(clientId);
    if (cached && cached.keptUntil > Date.now()) return cached.client;
    this.documents.delete(clientId);
    const { client, keepSeconds } = await fetchClientDocument(
      clientId,
      this.fetchImpl ?? publicDocumentFetch,
    );
    if (keepSeconds > 0) {
      if (this.documents.size >= CACHED_DOCUMENTS) this.documents.delete(this.documents.keys().next().value!);
      this.documents.set(clientId, { client, keptUntil: Date.now() + keepSeconds * 1000 });
    }
    return client;
  }
}

import { GRANTABLE_SCOPES } from '../auth/scopes';
import type { AgentSignInUrls } from './urls';

const DOCS = 'https://docs.sarati.io/agents/mcp/';
const CLIENT_AUTH_METHODS = ['none', 'client_secret_basic', 'client_secret_post'];

/** The protected resource metadata of `/mcp` (RFC 9728 §2). */
export function protectedResourceMetadata(urls: AgentSignInUrls): Record<string, unknown> {
  return {
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    scopes_supported: GRANTABLE_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Sarati',
    resource_documentation: DOCS,
  };
}

/** The authorization server metadata (RFC 8414 §2), its issuer exactly the one every response names. */
export function authorizationServerMetadata(urls: AgentSignInUrls): Record<string, unknown> {
  return {
    issuer: urls.issuer,
    authorization_endpoint: urls.authorization,
    token_endpoint: urls.token,
    registration_endpoint: urls.registration,
    revocation_endpoint: urls.revocation,
    scopes_supported: GRANTABLE_SCOPES,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: DOCS,
  };
}

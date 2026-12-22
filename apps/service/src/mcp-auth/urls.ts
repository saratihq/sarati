import { isLoopbackHost, type EnvConfig } from '../config/env.config';

/** The route prefix every agent sign-in endpoint is served under, no leading slash. */
export const OAUTH_PREFIX = 'api/oauth';

/** The path the MCP endpoint is served at, without its leading slash. */
export const MCP_PREFIX = 'mcp';

/** The client page a person approves an agent on. */
export const CONSENT_PAGE = '/oauth/authorize';

/** Where agent sign-in lives on this instance: every address is built from PUBLIC_BASE_URL, so the issuer an agent checks is the one it reached. */
export interface AgentSignInUrls {
  /** The authorization server's issuer, exactly as its metadata and every authorization response carry it. */
  issuer: string;
  /** The canonical URI of the MCP endpoint (RFC 8707): the one audience every access token is bound to. */
  resource: string;
  /** The protected resource metadata document for `resource` (RFC 9728). */
  resourceMetadata: string;
  /** The path that document is served at. */
  resourceMetadataPath: string;
  /** The path the authorization server metadata is served at (RFC 8414 §3.1). */
  serverMetadataPath: string;
  authorization: string;
  token: string;
  revocation: string;
  registration: string;
}

/** Agent sign-in is on with its addresses, or off saying why. */
export type AgentSignIn = { on: true; urls: AgentSignInUrls } | { on: false; why: string };

const OFF = 'Agent sign-in is off';

function baseFault(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `${OFF}: PUBLIC_BASE_URL is not a URL.`;
  }
  if (url.username || url.password || url.search || url.hash) {
    return `${OFF}: PUBLIC_BASE_URL must not carry a username, password, query string or fragment.`;
  }
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return null;
  return `${OFF}: PUBLIC_BASE_URL must be https — agent sign-in sends its codes and tokens there; plain http only reaches this machine.`;
}

/** `path` without the slashes it ends in, read once from its end. */
export function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end--;
  return path.slice(0, end);
}

/** Agent sign-in as PUBLIC_BASE_URL makes it: on wherever that is https, or http on this machine; off, fail-closed, otherwise. */
export function agentSignIn(env: Pick<EnvConfig, 'publicBaseUrl'>): AgentSignIn {
  const raw = env.publicBaseUrl.trim();
  if (!raw) return { on: false, why: `${OFF}: PUBLIC_BASE_URL is not set.` };
  const fault = baseFault(raw);
  if (fault) return { on: false, why: fault };
  const base = new URL(raw);
  const path = withoutTrailingSlashes(base.pathname);
  const issuer = `${base.origin}${path}`;
  const resource = `${issuer}/${MCP_PREFIX}`;
  const resourceMetadataPath = `/.well-known/oauth-protected-resource${path}/${MCP_PREFIX}`;
  return {
    on: true,
    urls: {
      issuer,
      resource,
      resourceMetadata: `${base.origin}${resourceMetadataPath}`,
      resourceMetadataPath,
      serverMetadataPath: `/.well-known/oauth-authorization-server${path}`,
      authorization: `${issuer}/${OAUTH_PREFIX}/authorize`,
      token: `${issuer}/${OAUTH_PREFIX}/token`,
      revocation: `${issuer}/${OAUTH_PREFIX}/revoke`,
      registration: `${issuer}/${OAUTH_PREFIX}/register`,
    },
  };
}

/** `raw` as the canonical resource it names, scheme and host case and a default port folded, or null when it is no absolute URL or carries a fragment. */
export function canonicalResource(raw: string): string | null {
  if (raw.includes('#')) return null;
  try {
    return new URL(raw).href;
  } catch {
    return null;
  }
}

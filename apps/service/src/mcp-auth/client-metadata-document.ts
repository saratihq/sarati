import {
  guardedFetch,
  ssrfAllowedHostsFromEnv,
  type FetchLike,
  type FetchLikeResponse,
} from '@sarati/actions-sdk';

import { errorMessage } from '../common/error-message';
import { isRecord } from '../common/json-util';
import { MAX_REDIRECT_URIS, redirectUriFault } from './redirect-uris';

const DOCUMENT_TIMEOUT_MS = 5_000;
/** The most a client's metadata may weigh, fetched as a document or sent to be registered. */
export const MAX_CLIENT_METADATA_BYTES = 5 * 1024;
const MAX_CLIENT_ID_LENGTH = 2048;
const MAX_CLIENT_NAME_LENGTH = 120;

/** An agent as Sarati knows it: its own words for its name, and where it may be sent back to. */
export interface OAuthClient {
  clientId: string;
  /** Self-declared: shown as the agent's own claim, never as verified. */
  clientName: string | null;
  redirectUris: readonly string[];
  /** Set only for a registered client that authenticates with a secret. */
  secretHash: string | null;
}

/** An agent Sarati cannot identify, saying why for the operator's log. */
export class ClientRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ClientRefused';
  }
}

/** A client's name as shown: control and format characters (bidi overrides included) dropped, trimmed, capped; null when nothing is left. */
export function displayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  return clean ? clean.slice(0, MAX_CLIENT_NAME_LENGTH) : null;
}

/** Whether `clientId` names a client metadata document: an https URL with a path, no fragment, credentials or dot segments. */
export function isDocumentClientId(clientId: unknown): clientId is string {
  if (typeof clientId !== 'string') return false;
  if (clientId.length > MAX_CLIENT_ID_LENGTH || !clientId.startsWith('https://')) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.username || url.password || clientId.includes('#')) return false;
  if (url.pathname === '/' || /\/\.{1,2}(\/|$)/.test(clientId.slice(url.origin.length))) return false;
  return url.href === clientId;
}

/** Seconds a document may be kept, as its Cache-Control says: none for `no-store`/`no-cache`, else `max-age` capped at a day, five minutes when it says nothing. */
export function cacheSeconds(cacheControl: string | null): number {
  const directives = (cacheControl ?? '').toLowerCase();
  if (/(^|[,\s])(no-store|no-cache|private)\b/.test(directives)) return 0;
  const maxAge = /(?:^|[,\s])max-age=(\d+)/.exec(directives)?.[1];
  return Math.min(maxAge === undefined ? 300 : Number(maxAge), 86_400);
}

function header(res: FetchLikeResponse, name: string): string | null {
  let value: string | null = null;
  res.headers.forEach((v, k) => {
    if (k.toLowerCase() === name) value = v;
  });
  return value;
}

async function cappedText(res: FetchLikeResponse): Promise<string> {
  const declared = Number(header(res, 'content-length') ?? '0');
  if (declared > MAX_CLIENT_METADATA_BYTES)
    throw new ClientRefused('its metadata document is larger than 5 KB');
  const body = (res as Partial<Pick<Response, 'body'>>).body;
  if (!body) return res.text();
  const reader = body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_CLIENT_METADATA_BYTES) {
      await reader.cancel();
      throw new ClientRefused('its metadata document is larger than 5 KB');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === 'string') ? value : null;
}

/** The client a fetched metadata document describes, refused unless it names `clientId` exactly and lists where it may be sent back. */
export function clientFromDocument(clientId: string, document: unknown): OAuthClient {
  if (!isRecord(document)) throw new ClientRefused('its metadata document is not a JSON object');
  if (document.client_id !== clientId) {
    throw new ClientRefused('its metadata document names a different client_id than the URL it is served at');
  }
  const clientName = displayName(document.client_name);
  if (!clientName) throw new ClientRefused('its metadata document has no client_name');
  const redirectUris = stringList(document.redirect_uris);
  if (!redirectUris || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
    throw new ClientRefused(`its metadata document must list 1 to ${MAX_REDIRECT_URIS} redirect_uris`);
  }
  const fault = redirectUris.map(redirectUriFault).find((f) => f !== null);
  if (fault) throw new ClientRefused(`its metadata document is refused: ${fault}`);
  const method = document.token_endpoint_auth_method;
  if (method !== undefined && method !== 'none') {
    throw new ClientRefused('a client named by a metadata document authenticates with no secret ("none")');
  }
  const grants = stringList(document.grant_types);
  if (grants && !grants.includes('authorization_code')) {
    throw new ClientRefused('its metadata document does not ask for the authorization_code grant');
  }
  const responses = stringList(document.response_types);
  if (responses && !responses.includes('code')) {
    throw new ClientRefused('its metadata document does not ask for the "code" response type');
  }
  return { clientId, clientName, redirectUris, secretHash: null };
}

/** The SSRF-guarded hop with no operator allowlist: an anonymous caller names the host, so one the allowlist lets past the guard is refused outright. */
export const publicDocumentFetch: FetchLike = (input, init) => {
  const host = new URL(String(input)).hostname.replace(/^\[|\]$/g, '');
  if (ssrfAllowedHostsFromEnv().includes(host)) {
    return Promise.reject(
      new ClientRefused(`its host ${host} is on the allowlist, so it is not a public one`),
    );
  }
  return guardedFetch(input, init);
};

/** Fetches the metadata document `clientId` names over `fetchImpl`, bounded in time and size and never following a redirect, with how long it may be kept. */
export async function fetchClientDocument(
  clientId: string,
  fetchImpl: FetchLike,
): Promise<{ client: OAuthClient; keepSeconds: number }> {
  let res: FetchLikeResponse;
  try {
    res = await fetchImpl(clientId, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(DOCUMENT_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch (err) {
    if (err instanceof ClientRefused) throw err;
    throw new ClientRefused(`its metadata document could not be fetched: ${errorMessage(err)}`);
  }
  if (res.status !== 200) throw new ClientRefused(`its metadata document answered ${res.status}, not 200`);
  let document: unknown;
  try {
    document = JSON.parse(await cappedText(res));
  } catch (err) {
    if (err instanceof ClientRefused) throw err;
    throw new ClientRefused(`its metadata document is not JSON: ${errorMessage(err)}`);
  }
  return {
    client: clientFromDocument(clientId, document),
    keepSeconds: cacheSeconds(header(res, 'cache-control')),
  };
}

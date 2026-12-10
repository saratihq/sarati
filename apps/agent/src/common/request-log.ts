import type { StdSerializedResults } from 'pino-http';

type SerializedRequest = StdSerializedResults['req'];
type SerializedResponse = StdSerializedResults['res'];

const REDACTED = '[REDACTED]';

const LOGGED_HEADERS = [
  'host',
  'origin',
  'referer',
  'user-agent',
  'accept',
  'content-type',
  'content-length',
  'x-org-id',
] as const;

const ORIGIN_HEADERS: ReadonlySet<string> = new Set(['origin', 'referer']);

const LOGGED_RESPONSE_HEADERS = ['content-type', 'content-length', 'x-request-id', 'retry-after'] as const;

function loggedQuery(query: string): string {
  return query
    .split('&')
    .map((pair) => {
      const equals = pair.indexOf('=');
      if (equals !== -1) return `${pair.slice(0, equals)}=${REDACTED}`;
      return pair === '' ? pair : REDACTED;
    })
    .join('&');
}

function loggedUrl(url: string): string {
  if (!url.startsWith('/') || url.startsWith('//')) return REDACTED;
  const [target = ''] = url.split('#', 1);
  const queryAt = target.indexOf('?');
  if (queryAt === -1) return target;
  return `${target.slice(0, queryAt)}?${loggedQuery(target.slice(queryAt + 1))}`;
}

function loggedHeaders(headers: SerializedRequest['headers']): Record<string, string> {
  const logged: Record<string, string> = {};
  for (const name of LOGGED_HEADERS) {
    const value = headers[name];
    if (value === undefined) continue;
    logged[name] = ORIGIN_HEADERS.has(name) ? (URL.parse(value)?.origin ?? REDACTED) : value;
  }
  return logged;
}

function loggedRequest(req: SerializedRequest): Record<string, unknown> {
  return {
    id: req.id,
    method: req.method,
    url: loggedUrl(req.url),
    headers: loggedHeaders(req.headers),
    // The address TRUST_PROXY_HOPS resolves, the one the agent sends on to the service, never X-Forwarded-For as written.
    remoteAddress: (req.raw as { ip?: string }).ip ?? req.remoteAddress,
  };
}

function loggedResponse(res: SerializedResponse): Record<string, unknown> {
  const headers: Record<string, unknown> = {};
  for (const name of LOGGED_RESPONSE_HEADERS) {
    if (res.headers[name] !== undefined) headers[name] = res.headers[name];
  }
  return { statusCode: res.statusCode, headers };
}

/** pino-http serializers for the request log: only the allowed headers, every query value replaced, no `query`/`params` copies of the URL, no URL that is not a path, and only the allowed response headers. */
export const REQUEST_LOG_SERIALIZERS = { req: loggedRequest, res: loggedResponse };

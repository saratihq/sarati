import { PATH_METADATA } from '@nestjs/common/constants';
import type { StdSerializedResults } from 'pino-http';

type SerializedRequest = StdSerializedResults['req'];
type SerializedResponse = StdSerializedResults['res'];

const REDACTED = '[REDACTED]';

/** The only request headers the request log prints, `origin` and `referer` as an origin alone; it leaves every other header out. */
export const LOGGED_HEADERS = [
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

/** The only response headers the request log prints; it leaves every other header out. */
export const LOGGED_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'x-request-id',
  'retry-after',
] as const;

const capabilityHandlers: { controller: object; handler: object }[] = [];
let resolved: { marked: number; templates: string[][] } = { marked: 0, templates: [] };

/** Marks a route whose path parameters are a capability, so holding its URL is holding the access: no log prints them. */
export const CapabilityPath = (): MethodDecorator => (target, _key, descriptor) => {
  capabilityHandlers.push({ controller: target.constructor, handler: descriptor.value as object });
};

const routePaths = (target: object): string[] =>
  [(Reflect.getMetadata(PATH_METADATA, target) as string | string[] | undefined) ?? []].flat();

function capabilityTemplates(): string[][] {
  // Resolved on use, as a method decorator runs before its controller declares its path.
  if (resolved.marked !== capabilityHandlers.length) {
    resolved = {
      marked: capabilityHandlers.length,
      templates: capabilityHandlers.flatMap(({ controller, handler }) =>
        routePaths(controller).flatMap((base) =>
          routePaths(handler).map((path) => `${base}/${path}`.split('/').filter(Boolean)),
        ),
      ),
    };
  }
  return resolved.templates;
}

const isParameter = (part: string | undefined): boolean => part?.startsWith(':') ?? false;

function loggedPath(path: string): string {
  const segments = path.split('/');
  const routed = segments.slice(1, segments.at(-1) === '' ? -1 : undefined).map((s) => s.toLowerCase());
  const matching = capabilityTemplates().filter(
    (template) =>
      template.length === routed.length &&
      template.every((part, i) => isParameter(part) || part.toLowerCase() === routed[i]),
  );
  if (matching.length === 0) return path;
  // A segment that a matching route fixes as a literal is that literal, never a credential.
  const printed = (i: number): boolean =>
    i === 0 || i > routed.length || matching.some((template) => !isParameter(template[i - 1]));
  return segments.map((segment, i) => (printed(i) ? segment : REDACTED)).join('/');
}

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

/** `url` as a log may print it: every query value and a capability route's parameters replaced, any fragment dropped. */
export function loggedUrl(url: string): string {
  if (!url.startsWith('/') || url.startsWith('//')) return REDACTED;
  const [target = ''] = url.split('#', 1);
  const queryAt = target.indexOf('?');
  if (queryAt === -1) return loggedPath(target);
  return `${loggedPath(target.slice(0, queryAt))}?${loggedQuery(target.slice(queryAt + 1))}`;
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
    // The address TRUST_PROXY_HOPS resolves, as the rate limit keys it, never X-Forwarded-For as written.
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

/** pino-http serializers for the request log: a request is printed with no credential and without the `query`/`params` copies of its URL, a response with only the allowed headers. */
export const REQUEST_LOG_SERIALIZERS = { req: loggedRequest, res: loggedResponse };

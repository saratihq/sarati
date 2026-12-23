import { request } from 'undici';

import { errorMessage } from './error-message';

const HTTP_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;

/** A call to an operator-configured service that got no usable answer: unreachable, broken off or too large; the message names the address without its query. */
export class BoundedRequestError extends Error {
  constructor(
    message: string,
    /** Whether the request certainly never left, since no connection ever stood; false wherever that is in doubt. */
    readonly neverSent = false,
  ) {
    super(message);
  }
}

// An error of finding the address or of connecting to it, for each of its addresses when several were tried.
function neverConnected(err: unknown): boolean {
  const { code, syscall, errors } = err as NodeJS.ErrnoException & { errors?: unknown[] };
  if (Array.isArray(errors) && errors.length > 0) return errors.every(neverConnected);
  return code === 'UND_ERR_CONNECT_TIMEOUT' || syscall === 'connect' || syscall === 'getaddrinfo';
}

/** What the service answered: its body, and that body parsed when it is JSON. */
export interface BoundedAnswer {
  status: number;
  json: unknown;
  text: string;
}

/** How large an answer a call takes, and how long it may take: connecting, the headers and the whole body together. */
export interface BoundedLimits {
  timeoutMs: number;
  maxBytes: number;
}

const DEFAULT_LIMITS: BoundedLimits = { timeoutMs: HTTP_TIMEOUT_MS, maxBytes: MAX_BODY_BYTES };

/** A URL as `origin + path`, never its query. */
export function where(url: string): string {
  const { origin, pathname } = new URL(url);
  return `${origin}${pathname}`;
}

/** One call to an operator-configured service: no redirects followed, bounded in time and size, the JSON body parsed when there is one. */
export async function boundedRequest(
  url: string,
  init: { method: 'GET' | 'POST' | 'DELETE'; headers: Record<string, string>; body?: string },
  { timeoutMs, maxBytes }: BoundedLimits = DEFAULT_LIMITS,
): Promise<BoundedAnswer> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const failure = (doing: string, err: unknown): BoundedRequestError =>
    deadline.aborted
      ? new BoundedRequestError(`${where(url)} did not answer within ${timeoutMs / 1000} s`)
      : new BoundedRequestError(`${where(url)} ${doing}: ${errorMessage(err)}`, neverConnected(err));
  let res: Awaited<ReturnType<typeof request>>;
  try {
    res = await request(url, {
      ...init,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      signal: deadline,
    });
  } catch (err) {
    throw failure('could not be reached', err);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) {
        throw new BoundedRequestError(
          `${where(url)} answered with more than ${Math.floor(maxBytes / 1024)} KB`,
        );
      }
      chunks.push(chunk);
    }
  } catch (err) {
    if (err instanceof BoundedRequestError) throw err;
    throw failure('broke off its answer', err);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.statusCode, json, text };
}

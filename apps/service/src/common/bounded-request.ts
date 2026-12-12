import type { IncomingHttpHeaders } from 'node:http';

import { request } from 'undici';

import { errorMessage } from './error-message';

const HTTP_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;

/** A call to an operator-configured service that got no usable answer: unreachable, broken off or too large; the message names the address without its query. */
export class BoundedRequestError extends Error {}

/** What the service answered, its JSON body parsed when there is one. */
export interface BoundedAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  json: unknown;
}

/** A URL as `origin + path`, never its query. */
export function where(url: string): string {
  const { origin, pathname } = new URL(url);
  return `${origin}${pathname}`;
}

/** One call to an operator-configured service: no redirects followed, bounded in time and size, the JSON body parsed when there is one. */
export async function boundedRequest(
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string },
): Promise<BoundedAnswer> {
  let res: Awaited<ReturnType<typeof request>>;
  try {
    res = await request(url, { ...init, headersTimeout: HTTP_TIMEOUT_MS, bodyTimeout: HTTP_TIMEOUT_MS });
  } catch (err) {
    throw new BoundedRequestError(`${where(url)} could not be reached: ${errorMessage(err)}`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new BoundedRequestError(`${where(url)} answered with more than 64 KB`);
      chunks.push(chunk);
    }
  } catch (err) {
    if (err instanceof BoundedRequestError) throw err;
    throw new BoundedRequestError(`${where(url)} broke off its answer: ${errorMessage(err)}`);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.statusCode, headers: res.headers, json };
}

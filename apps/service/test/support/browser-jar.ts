import { decodeJwt } from 'jose';
import type request from 'supertest';

/** What a browser marks a request from this site's own page with. */
export const SAME_SITE = { 'Sec-Fetch-Site': 'same-origin' };

/** One browser: its address, its user agent, and what it holds — an access token and the refresh cookie. */
export interface Jar {
  address: string;
  agent: string;
  token: string;
  cookie: string;
}

/** The refresh cookie an answer sets, or null when it leaves the browser's alone. */
export function refreshCookieOf(res: request.Response): { value: string; attributes: string } | null {
  const raw = ([] as string[])
    .concat(res.headers['set-cookie'] ?? [])
    .find((c) => c.startsWith('sarati_refresh='));
  if (!raw) return null;
  const [pair, ...attributes] = raw.split('; ');
  return { value: pair!.slice('sarati_refresh='.length), attributes: attributes.join('; ') };
}

/** The session a browser's access token names. */
export const sessionIdOf = (jar: { token: string }): string => decodeJwt(jar.token).sid as string;

/** The browser once an answer has given it a session: its new token and cookie. */
export const holding = (jar: Jar, res: request.Response): Jar => ({
  ...jar,
  token: res.body.token as string,
  cookie: refreshCookieOf(res)!.value,
});

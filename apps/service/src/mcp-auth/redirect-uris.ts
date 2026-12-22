import { isLoopbackHost } from '../config/env.config';

/** The longest redirect URI a client may register. */
export const MAX_REDIRECT_URI_LENGTH = 2048;

/** The most redirect URIs one client may register. */
export const MAX_REDIRECT_URIS = 10;

const parse = (raw: string): URL | null => {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};

const isLoopback = (url: URL): boolean => url.protocol === 'http:' && isLoopbackHost(url.hostname);

const SPACE_OR_CONTROL = /[\p{Cc}\s]/u;

/** Whether `raw` sends the browser back to the person's own computer: http on localhost, 127.0.0.1 or [::1]. */
export function isLoopbackRedirectUri(raw: string): boolean {
  const url = parse(raw);
  return url !== null && isLoopback(url);
}

/** Why `raw` cannot be a redirect URI, or null: it must be https, or http on a loopback host, with no fragment, credentials, spaces or control characters. */
export function redirectUriFault(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return 'a redirect URI must be a non-empty string';
  if (raw.length > MAX_REDIRECT_URI_LENGTH)
    return `a redirect URI is longer than ${MAX_REDIRECT_URI_LENGTH} characters`;
  if (SPACE_OR_CONTROL.test(raw)) return 'a redirect URI carries a space or a control character';
  const url = parse(raw);
  if (!url) return 'a redirect URI is not an absolute URL';
  if (raw.includes('#')) return 'a redirect URI carries a fragment';
  if (url.username || url.password) return 'a redirect URI carries a username or password';
  if (url.protocol !== 'https:' && !isLoopback(url)) {
    return 'a redirect URI must use https, or http on localhost, 127.0.0.1 or [::1]';
  }
  return null;
}

/** Whether `presented` is one of `registered`, exactly — except that a loopback one may name any port (RFC 8252 §7.3). */
export function redirectUriRegistered(registered: readonly string[], presented: string): boolean {
  if (registered.includes(presented)) return true;
  const asked = parse(presented);
  if (!asked || !isLoopback(asked) || presented.includes('#')) return false;
  const portless = (url: URL): string => {
    const copy = new URL(url.href);
    copy.port = '';
    return copy.href;
  };
  return registered.some((raw) => {
    const url = parse(raw);
    return url !== null && isLoopback(url) && portless(url) === portless(asked);
  });
}

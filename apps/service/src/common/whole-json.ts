// JSON.stringify writes these escapes only for a NUL and for half of a surrogate pair; an escaped backslash is matched first, so text that merely spells one stays.
const BROKEN = /\\(?:\\|u(0000|d[89a-f][0-9a-f]{2}))/g;

/** `value` as JSON whose every text, keys included, Postgres can read out of a `json` column: a NUL or half an emoji, which it stores there and then fails on, becomes U+FFFD. */
export function wholeJson(value: unknown): string {
  return JSON.stringify(value).replace(BROKEN, (escape: string, broken?: string) =>
    broken ? '\ufffd' : escape,
  );
}

/** `value` as {@link wholeJson} keeps it, for a column whose driver writes the JSON itself. */
export function whole<T>(value: T): T {
  return JSON.parse(wholeJson(value)) as T;
}

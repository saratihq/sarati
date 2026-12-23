// JSON.stringify writes these escapes only for a NUL and for half of a surrogate pair; an escaped backslash is matched first, so text that merely spells one stays.
const BROKEN = /\\(?:\\|u(0000|d[89a-f][0-9a-f]{2}))/g;

/** `value` as JSON whose every text, keys included, Postgres can read out of a `json` column: a NUL or half an emoji, which it stores there and then fails on, becomes U+FFFD. */
export function wholeJson(value: unknown): string {
  return mended(JSON.stringify(value));
}

/** `value` as {@link wholeJson} keeps it: for a column whose driver writes the JSON itself, or a `text` one, which refuses a NUL. */
export function whole<T>(value: T): T {
  if (value === undefined || value === null) return value;
  const json = JSON.stringify(value);
  const kept = mended(json);
  return kept === json ? value : (JSON.parse(kept) as T);
}

/** The first `max` characters of `text`, one fewer where the last would be half an emoji; copied, as a slice keeps the whole text in memory. */
export function cutText(text: string, max: number): string {
  const last = text.length > max ? text.charCodeAt(max - 1) : 0;
  return Buffer.from(text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)).toString();
}

function mended(json: string): string {
  return json.replace(BROKEN, (escape: string, broken?: string) => (broken ? '\ufffd' : escape));
}

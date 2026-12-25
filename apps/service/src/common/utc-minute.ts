/** A time as sentences for people write it, to the minute: `2026-12-24 10:15 UTC`. */
export function utcMinute(at: Date): string {
  return `${at
    .toISOString()
    .replace('T', ' ')
    .replace(/:\d\d\.\d+Z$/, '')} UTC`;
}

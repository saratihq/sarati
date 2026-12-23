type Names = ReadonlyArray<readonly [RegExp, string]>;

const BROWSERS: Names = [
  [/Edg(?:e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];

// Ahead of the systems their user agents also name: an iPhone says "like Mac OS X", Android says Linux.
const SYSTEMS: Names = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/CrOS/, 'ChromeOS'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Linux/, 'Linux'],
];

/** A device as a person recognises it, e.g. "Chrome on macOS", from its user agent; null when that names neither a browser nor a system known here, so no text a client sent is ever in it. */
export function deviceNameOf(userAgent: string | null): string | null {
  const named = (names: Names): string | undefined =>
    names.find(([pattern]) => pattern.test(userAgent ?? ''))?.[1];
  return [named(BROWSERS), named(SYSTEMS)].filter(Boolean).join(' on ') || null;
}

// `includes` compares again from almost every place once the wanted text is longer than what V8 looks back over (250 units).
const LONG_WANTED = 200;

/** Whether looking for `wanted` reads a text unit by unit, rather than skipping through it as `includes` does. */
export const isLongSearch = (wanted: string): boolean => wanted.length > LONG_WANTED;

/** `text.includes(wanted)`, in time that grows with the two lengths added, never multiplied. */
export function textIncludes(text: string, wanted: string): boolean {
  if (!isLongSearch(wanted) || wanted.length > text.length) return text.includes(wanted);
  const matched = matcher(wanted);
  for (let i = 0, length = 0; i < text.length; i++) {
    length = matched(length, text.charCodeAt(i));
    if (length === wanted.length) return true;
  }
  return false;
}

// Knuth-Morris-Pratt: how much of `wanted` ends at the next unit, given how much ended at the one before it.
function matcher(wanted: string): (length: number, unit: number) => number {
  const shorter = new Uint32Array(wanted.length);
  const next = (length: number, unit: number): number => {
    while (length > 0 && wanted.charCodeAt(length) !== unit) length = shorter[length - 1]!;
    return wanted.charCodeAt(length) === unit ? length + 1 : 0;
  };
  for (let i = 1; i < wanted.length; i++) shorter[i] = next(shorter[i - 1]!, wanted.charCodeAt(i));
  return next;
}

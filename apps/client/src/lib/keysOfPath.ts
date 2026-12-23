const BRACKETED = /\[(['"])((?:\\[\s\S]|(?!\1\])[^\\])*)\1\]/y;
// Up to the next dot or bracketed key; any other bracket belongs to the name.
const PLAIN = /(^|\.)((?:(?!\[['"])[^.])*)/y;

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/** What stands between the quotes: escapes as in JSON, and `\'`. */
function unescaped(inside: string): string | null {
  const inJson = inside.replace(/\\[\s\S]|"/g, (part) => (part === '"' ? '\\"' : part === "\\'" ? "'" : part));
  try {
    return JSON.parse(`"${inJson}"`) as string;
  } catch {
    return null;
  }
}

/** The keys of a path as the service's `pathOf` writes it, `data['user.name'].id`; null for one that can't be read, such as a bracketed key that never closes. */
export function keysOfPath(text: string): string[] | null {
  const keys: string[] = [];
  let at = 0;
  do {
    const bracketed = matchAt(BRACKETED, text, at);
    const next = bracketed ?? matchAt(PLAIN, text, at);
    const key = next && (bracketed ? unescaped(next[2]) : next[2]);
    if (!next || key === null || (next[0] === "" && text !== "")) return null;
    keys.push(key);
    at += next[0].length;
  } while (at < text.length);
  return keys;
}

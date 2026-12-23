/** Where a `{{…}}` stands in a text: from its first `{` to just after its last `}`. */
export interface ReferenceSpan {
  start: number;
  end: number;
}

/** A `{{…}}` and what stands between its braces, spaces included; never empty and never holding a `}`. */
export interface FoundReference extends ReferenceSpan {
  content: string;
}

/** Every `{{…}}` in `text`, in order: each runs from the first `{{` before a `}` to that `}`, which another has to follow. */
export function* findReferences(text: string): Generator<FoundReference> {
  let from = 0;
  for (;;) {
    const start = text.indexOf('{{', from);
    if (start === -1) return;
    const close = text.indexOf('}', start + 2);
    if (close === -1) return;
    if (text[close + 1] === '}' && close > start + 2) {
      yield { start, end: close + 2, content: text.slice(start + 2, close) };
    }
    from = close + 1;
  }
}

/** The one `{{…}}` that `text` is, spaces around it aside, so it stands for the value itself; null when `text` holds anything else. */
export function wholeReference(text: string): FoundReference | null {
  const [first] = findReferences(text);
  if (!first) return null;
  return text.slice(0, first.start).trim() === '' && text.slice(first.end).trim() === '' ? first : null;
}

/** Every `{{…}}` in every text of `value`, at any depth, in order. */
export function* referencesIn(value: unknown): Generator<FoundReference> {
  const left = [value];
  while (left.length > 0) {
    const next = left.pop();
    if (typeof next === 'string') yield* findReferences(next);
    else if (next !== null && typeof next === 'object') {
      const inner: unknown[] = Object.values(next);
      for (let i = inner.length - 1; i >= 0; i--) left.push(inner[i]);
    }
  }
}

/** `text` with each reference in `found` replaced by `replace(reference)`. */
export function replaceReferences<T extends ReferenceSpan>(
  text: string,
  found: Iterable<T>,
  replace: (reference: T) => string,
): string {
  const parts: string[] = [];
  let from = 0;
  for (const reference of found) {
    parts.push(text.slice(from, reference.start), replace(reference));
    from = reference.end;
  }
  parts.push(text.slice(from));
  return parts.join('');
}

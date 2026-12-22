import { findReferences, replaceReferences, type ReferenceSpan } from './reference-scan';

/** `{{$account.<field>}}`: the account a step RUNS AS, filled by the action router once `decideRunAs` has decided it (constitution #17, #18). */

/** The reserved root — persisted in saved workflows, so renaming it is a data migration. */
export const ACCOUNT_REF_ROOT = '$account';

/** What a `{{$account.…}}` reference may read — persisted in saved workflows, like the root. */
export const ACCOUNT_REF_FIELDS = ['email', 'handle', 'id', 'name'] as const;

export type AccountRefField = (typeof ACCOUNT_REF_FIELDS)[number];

// What follows the `{{` of an account reference: the root, then its field or nothing.
const ACCOUNT_ROOT = /\s*\$account\s*(?:\.|$)/y;

/** Every `{{$account…}}` in `text`, in order, with the field it reads: `''` for one that names no field. */
function* findAccountRefs(text: string): Generator<ReferenceSpan & { field: string }> {
  for (const { start, end, content } of findReferences(text)) {
    const opened = `{{${content}`;
    // Of several `{{` before the `}}`, the reference starts at the first one the root follows.
    for (let at = 0; at !== -1; at = opened.indexOf('{{', at + 1)) {
      ACCOUNT_ROOT.lastIndex = at + 2;
      if (!ACCOUNT_ROOT.test(opened)) continue;
      yield { start: start + at, end, field: opened.slice(ACCOUNT_ROOT.lastIndex).trim() };
      break;
    }
  }
}

export function isAccountRefField(field: string): field is AccountRefField {
  return (ACCOUNT_REF_FIELDS as readonly string[]).includes(field);
}

/** How a reference to `field` reads in a message: `{{$account.email}}`, or `{{$account}}` when it names none. */
export function accountRefText(field: string): string {
  return field ? `{{${ACCOUNT_REF_ROOT}.${field}}}` : `{{${ACCOUNT_REF_ROOT}}}`;
}

/** The field each `{{$account…}}` in `value` reads, in order — `''` for one that names no field. */
export function accountRefFields(value: unknown): string[] {
  const fields: string[] = [];
  visitStrings(value, (text) => {
    for (const { field } of findAccountRefs(text)) fields.push(field);
  });
  return fields;
}

/** `value` with every `{{$account…}}` replaced by `read(field)`, which throws for a field it cannot fill. */
export function fillAccountRefs(value: unknown, read: (field: string) => string): unknown {
  if (typeof value === 'string') {
    return replaceReferences(value, findAccountRefs(value), ({ field }) => read(field));
  }
  if (Array.isArray(value)) return value.map((v) => fillAccountRefs(v, read));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = fillAccountRefs(v, read);
    return out;
  }
  return value;
}

function visitStrings(value: unknown, visit: (text: string) => void): void {
  if (typeof value === 'string') {
    visit(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) visitStrings(v, visit);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) visitStrings(v, visit);
  }
}

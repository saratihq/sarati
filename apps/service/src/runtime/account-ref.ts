import { referencesIn, type FoundReference } from './reference-scan';

/** `{{$account.<field>}}`: the account a step RUNS AS, filled once the action router knows it from `decideRunAs` (constitution #17, #18). */

/** The reserved root — persisted in saved workflows, so renaming it is a data migration. */
export const ACCOUNT_REF_ROOT = '$account';

/** What a `{{$account.…}}` reference may read — persisted in saved workflows, like the root. */
export const ACCOUNT_REF_FIELDS = ['email', 'handle', 'id', 'name'] as const;

export type AccountRefField = (typeof ACCOUNT_REF_FIELDS)[number];

// What follows the `{{` of an account reference: the root, then its field or nothing.
const ACCOUNT_ROOT = /\s*\$account\s*(?:\.|$)/y;

/** The account reference in a `{{…}}`: the field it reads, `''` when it names none, and where it starts; null when it holds none. */
export function accountRefIn({ start, content }: FoundReference): { start: number; field: string } | null {
  const opened = `{{${content}`;
  // Of several `{{` before the `}}`, the reference starts at the first one the root follows.
  for (let at = 0; at !== -1; at = opened.indexOf('{{', at + 1)) {
    ACCOUNT_ROOT.lastIndex = at + 2;
    if (ACCOUNT_ROOT.test(opened)) {
      return { start: start + at, field: opened.slice(ACCOUNT_ROOT.lastIndex).trim() };
    }
  }
  return null;
}

/** The `{{$account…}}` a step's own fields hold, for the action router to have filled once it knows the account. */
export interface WrittenAccountRefs {
  /** The field each one reads, in order: `''` for one that names no field. */
  fields: readonly string[];
  /** The step's whole input, with `read(field)` in place of each; `read` throws for a field it cannot fill. */
  fill(read: (field: string) => string): Record<string, unknown>;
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
  for (const found of referencesIn(value)) {
    const account = accountRefIn(found);
    if (account) fields.push(account.field);
  }
  return fields;
}

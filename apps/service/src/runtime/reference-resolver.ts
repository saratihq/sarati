/**
 * Resolve `{{stepId.path.to.field}}` references against the outputs of already-run steps. A string
 * that is EXACTLY one reference resolves to the value with its TYPE PRESERVED; an embedded
 * reference interpolates as a string. Paths are dot-separated and numeric segments index arrays.
 * An unknown step id fails fast (a mis-wired plan is a bug, not a blank); a path running off the
 * end resolves to `undefined`, mirroring property access. Each text is read ONCE, as the workflow
 * holds it: what a reference fills in is never read for references itself (constitution #17).
 */

import { accountRefIn } from './account-ref';
import { isFileHandle } from './blob-store';
import { findReferences, replaceReferences, type FoundReference } from './reference-scan';
import { StepInputBudget } from './step-input-budget';

/**
 * Optional honesty sink, called only for a FULL-STRING `{{ref}}` resolving to `undefined` — never
 * for an embedded ref (where `''` can be intentional), a reserved `$`-ref, or a real `null`.
 */
export type UnresolvedRefSink = (ref: string) => void;

/** What a `{{$account.<field>}}` reads; without one, account references stay as they are written. */
export type AccountReader = (field: string) => string;

export function resolveReferences(
  props: Record<string, unknown>,
  outputs: Record<string, unknown>,
  onUnresolved?: UnresolvedRefSink,
  budget = new StepInputBudget(),
  readAccount?: AccountReader,
): Record<string, unknown> {
  return resolveReference(props, outputs, onUnresolved, budget, readAccount) as Record<string, unknown>;
}

/**
 * Resolve a single value (type preserved); strings/arrays/objects recurse, anything else passes through.
 * What is filled in is counted against `budget`; a value that is exactly one reference copies nothing, so it is not.
 */
export function resolveReference(
  value: unknown,
  outputs: Record<string, unknown>,
  onUnresolved?: UnresolvedRefSink,
  budget = new StepInputBudget(),
  readAccount?: AccountReader,
): unknown {
  return budget.fill(value, (text) => resolveString(text, outputs, budget, onUnresolved, readAccount));
}

// `$`-prefixed refs are RESERVED: none names a step, and only `$account` is ever filled.
const isReserved = (ref: string): boolean => ref.trim().startsWith('$');

function resolveString(
  str: string,
  outputs: Record<string, unknown>,
  budget: StepInputBudget,
  onUnresolved?: UnresolvedRefSink,
  readAccount?: AccountReader,
): unknown {
  const [first] = findReferences(str);
  const whole = first && str.slice(0, first.start).trim() === '' && str.slice(first.end).trim() === '';
  if (whole && !isReserved(refOf(first))) {
    const ref = refOf(first);
    const value = lookup(ref, outputs); // whole string is one ref → keep the value's type
    // `null` is a real value, not a miss.
    if (value === undefined) onUnresolved?.(ref);
    return value;
  }
  return replaceReferences(str, findReferences(str), (found) => {
    const ref = refOf(found);
    if (!isReserved(ref)) return interpolate(lookup(ref, outputs), budget);
    const account = readAccount ? accountRefIn(found) : null;
    if (!readAccount || !account) return str.slice(found.start, found.end);
    return str.slice(found.start, account.start) + budget.takeText(readAccount(account.field));
  });
}

// Braces around nothing but spaces keep one, so the error quotes them as written: `{{ }}`.
const refOf = ({ content }: FoundReference): string => content.trim() || content.slice(-1);

function lookup(ref: string, outputs: Record<string, unknown>): unknown {
  const segments = ref
    .split('.')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const [stepId, ...path] = segments;
  if (stepId === undefined) throw new Error(`Empty reference "{{${ref}}}"`);
  if (!Object.prototype.hasOwnProperty.call(outputs, stepId)) {
    throw new Error(`Reference {{${ref}}} points at unknown step "${stepId}"`);
  }

  let current: unknown = outputs[stepId];
  for (const key of path) {
    if (current === null || current === undefined) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function interpolate(value: unknown, budget: StepInputBudget): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return budget.takeText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint')
    return budget.takeText(String(value));
  // A file is bytes, not text — embedding it would stringify the handle to noise and lose the file.
  if (isFileHandle(value)) {
    throw new Error('a file cannot be embedded in a string — reference it directly, e.g. {{step.file}}');
  }
  return budget.takeJson(value);
}

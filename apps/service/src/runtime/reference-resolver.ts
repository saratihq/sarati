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
import { type FailedRead, type FailureReader, valueAt } from './failed-reads';
import { type Alternative, asWritten, readingInPlan } from './reference-grammar';
import { findReferences, replaceReferences, wholeReference, type FoundReference } from './reference-scan';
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
  failures?: FailureReader,
): Record<string, unknown> {
  return resolveReference(props, outputs, onUnresolved, budget, readAccount, failures) as Record<
    string,
    unknown
  >;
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
  failures?: FailureReader,
): unknown {
  return budget.fill(value, (text) =>
    resolveString(text, outputs, budget, onUnresolved, readAccount, failures),
  );
}

// `$`-prefixed refs are RESERVED: none names a step, and only `$account` is ever filled.
const isReserved = ([first, ...others]: Alternative[]): boolean =>
  others.length === 0 && first !== undefined && 'text' in first && first.text.startsWith('$');

function resolveString(
  str: string,
  outputs: Record<string, unknown>,
  budget: StepInputBudget,
  onUnresolved?: UnresolvedRefSink,
  readAccount?: AccountReader,
  failures?: FailureReader,
): unknown {
  const whole = wholeReference(str);
  if (whole) {
    const { alternatives } = readingInPlan(whole.content);
    if (!isReserved(alternatives)) {
      const value = read(whole, alternatives, outputs, failures); // whole string is one ref → keep the value's type
      // `null` is a real value, not a miss.
      if (value === undefined) onUnresolved?.(refOf(whole));
      return value;
    }
  }
  return replaceReferences(str, findReferences(str), (found) => {
    const { alternatives } = readingInPlan(found.content);
    if (!isReserved(alternatives)) return interpolate(read(found, alternatives, outputs, failures), budget);
    const account = readAccount ? accountRefIn(found) : null;
    if (!readAccount || !account) return str.slice(found.start, found.end);
    return str.slice(found.start, account.start) + budget.takeText(readAccount(account.field));
  });
}

// Braces around nothing but spaces keep one, so the error quotes them as written: `{{ }}`.
const refOf = ({ content }: FoundReference): string => asWritten(content).trim() || content.slice(-1);

/** The first of `alternatives` that has a value; of several, null is none, and so is a step the workflow doesn't have, but for the first. */
function read(
  found: FoundReference,
  alternatives: readonly Alternative[],
  outputs: Record<string, unknown>,
  failures?: FailureReader,
): unknown {
  const alone = alternatives.length === 1;
  const failed: FailedRead[] = [];
  for (const [i, alternative] of alternatives.entries()) {
    if ('fixed' in alternative) return alternative.fixed;
    const root = alternative.path[0]?.name;
    if (root === undefined) throw new Error(`Empty reference "{{${refOf(found)}}}"`);
    if (!Object.hasOwn(outputs, root)) {
      if (i > 0) continue;
      throw new Error(`Reference {{${refOf(found)}}} points at unknown step "${root}"`);
    }
    const failure = failures?.failedOn(alternative.path, outputs, alone);
    if (failure) {
      failed.push(failure);
      continue;
    }
    const value = valueAt(alternative.path, outputs);
    if (alone || (value !== undefined && value !== null)) return value;
  }
  const refusal = failed.length === alternatives.length && failures?.refusal(failed, refOf(found));
  if (refusal) throw new Error(refusal.message);
  return undefined;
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

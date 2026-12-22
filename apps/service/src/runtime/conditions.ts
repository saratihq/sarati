import { CHARS_PER_KEY, ConditionBudget } from './condition-budget';
import { resolveReference, type UnresolvedRefSink } from './reference-resolver';
import { isLongSearch, textIncludes } from './text-search';

/**
 * Conditions for `if` routers. Structured (not an eval'd
 * expression string) so they're safe and serializable. Both operands may be
 * `{{ref}}` strings resolved against the run scope, or literals.
 */
export type CompareOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'truthy' | 'falsy';

export interface Condition {
  /** Left operand: a literal, or a `{{ref}}` string resolved against scope. */
  left: unknown;
  op: CompareOp;
  /** Right operand (resolved like `left`); unused for `truthy`/`falsy`. */
  right?: unknown;
}

/** A router: an `if` with one condition, or a `switch` with cases in order. */
export type Router =
  { kind: 'if'; condition: Condition } | { kind: 'switch'; cases: ReadonlyArray<{ condition: Condition }> };

/** The port `router` takes over `scope`: an `if` 0 when its condition holds, else 1; a `switch` its first case that holds, else its default. */
export function routedPort(
  router: Router,
  scope: Record<string, unknown>,
  onUnresolved?: UnresolvedRefSink,
  budget = new ConditionBudget(),
): number {
  if (router.kind === 'if') return evaluateCondition(router.condition, scope, onUnresolved, budget) ? 0 : 1;
  const matched = router.cases.findIndex((c) => evaluateCondition(c.condition, scope, onUnresolved, budget));
  return matched === -1 ? router.cases.length : matched;
}

export function evaluateCondition(
  condition: Condition,
  scope: Record<string, unknown>,
  onUnresolved?: UnresolvedRefSink,
  budget = new ConditionBudget(),
): boolean {
  budget.begin();
  // `truthy`/`falsy` ARE the test for absence, so a missing value there is the answer, not a problem.
  const sink = condition.op === 'truthy' || condition.op === 'falsy' ? undefined : onUnresolved;
  const left = resolveReference(condition.left, scope, sink, budget);
  if (condition.op === 'truthy') return isTruthy(left, budget);
  if (condition.op === 'falsy') return !isTruthy(left, budget);

  const right = resolveReference(condition.right, scope, sink, budget);
  switch (condition.op) {
    case 'eq':
      return equalTo(right, budget)(left);
    case 'ne':
      return !equalTo(right, budget)(left);
    case 'gt':
      return toNumber(left, budget) > toNumber(right, budget);
    case 'gte':
      return toNumber(left, budget) >= toNumber(right, budget);
    case 'lt':
      return toNumber(left, budget) < toNumber(right, budget);
    case 'lte':
      return toNumber(left, budget) <= toNumber(right, budget);
    case 'contains':
      return contains(left, right, budget);
    default:
      return false;
  }
}

/** Workflow-author-friendly truthiness: empty string/array/object count as false. */
function isTruthy(v: unknown, budget: ConditionBudget): boolean {
  budget.read(1);
  if (v === null || v === undefined) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (typeof v === 'string') return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') {
    const keys = Object.keys(v).length;
    budget.read(keys * CHARS_PER_KEY);
    return keys > 0;
  }
  return Boolean(v);
}

function toNumber(v: unknown, budget: ConditionBudget): number {
  budget.read(1 + (typeof v === 'string' ? v.length : 0));
  if (typeof v === 'number') return v;
  if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'bigint') return Number(v);
  return NaN;
}

/** Whether a value equals `wanted`, objects and arrays by their JSON; `wanted` is printed once however many values are asked. */
function equalTo(wanted: unknown, budget: ConditionBudget): (value: unknown) => boolean {
  let printed: string | undefined;
  return (value) => {
    const texts = typeof value === 'string' && typeof wanted === 'string';
    budget.skim(texts ? Math.min(value.length, wanted.length) : 0);
    if (value === wanted) return true;
    if (value === null || wanted === null || typeof value !== 'object' || typeof wanted !== 'object')
      return false;
    const text = budget.print(value);
    printed ??= budget.print(wanted);
    return text === printed;
  };
}

function contains(left: unknown, right: unknown, budget: ConditionBudget): boolean {
  if (typeof left === 'string') {
    const needle =
      typeof right === 'string'
        ? right
        : typeof right === 'number' || typeof right === 'boolean' || typeof right === 'bigint'
          ? String(right)
          : '';
    if (isLongSearch(needle)) budget.read(left.length + needle.length);
    else budget.skim(left.length);
    return needle.length > 0 && textIncludes(left, needle);
  }
  if (Array.isArray(left)) return left.some(equalTo(right, budget));
  return false;
}

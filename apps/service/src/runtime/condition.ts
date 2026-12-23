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

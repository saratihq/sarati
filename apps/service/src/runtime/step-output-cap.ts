import { DomainError } from '../common/domain-error';
import { sizeText } from './size-text';
import { dataRefusal, heldBytes } from './stored-data';

export { sizeText } from './size-text';
export { jsonBytesExceed } from './stored-data';

/** STEP_OUTPUT_MAX_BYTES unset: 4 MiB, above the largest request body a webhook may deliver. */
export const DEFAULT_STEP_OUTPUT_MAX_BYTES = 4_194_304;

/** DI seam for STEP_OUTPUT_MAX_BYTES; unbound, a run is capped at {@link DEFAULT_STEP_OUTPUT_MAX_BYTES}. */
export const STEP_OUTPUT_MAX_BYTES = Symbol('STEP_OUTPUT_MAX_BYTES');

/** The code a step refused for its output's size fails with. */
export const STEP_OUTPUT_TOO_LARGE = 'step_output_too_large';

/** A step refused for returning more than `max` bytes: a plain step error an error lane, continue-on-fail or an agent takes. */
export function stepOutputTooLarge(max: number): DomainError {
  return new DomainError(
    `Step returned too much data: more than ${sizeText(max)}, the most one step may return (STEP_OUTPUT_MAX_BYTES). Return less: pick the fields you need, filter, or fetch a page at a time.`,
    422,
    { code: STEP_OUTPUT_TOO_LARGE },
  );
}

/** The bytes `value` holds as a step's output, or, where no step may return it, the error that step fails with; `max` is the most bytes, 0 for no limit. */
export function stepOutputSize(value: unknown, max: number): number | DomainError {
  const size = heldBytes(value, max);
  return size === null ? stepOutputTooLarge(max) : (dataRefusal(value, max, 422) ?? size);
}

import { DomainError } from '../common/domain-error';
import { DEFAULT_STEP_OUTPUT_MAX_BYTES, jsonBytesExceed, sizeText } from './step-output-cap';

/** The code a step refused for its input's size, once its references are filled in, fails with. */
export const STEP_INPUT_TOO_LARGE = 'step_input_too_large';

// How many whole step outputs one step's input may hold.
const OUTPUTS_PER_INPUT = 4;

/** A step refused for an input over `max` bytes; `where` names what has no step row of its own, such as an If. */
export function stepInputTooLarge(max: number, where?: string): DomainError {
  return new DomainError(
    `${where ? `${where}: this` : 'This'} step's input is too large: more than ${sizeText(max)} after its references were filled in, the most one step may take (${OUTPUTS_PER_INPUT} × STEP_OUTPUT_MAX_BYTES). Pass less: reference only the fields you need, or split the step.`,
    422,
    { code: STEP_INPUT_TOO_LARGE },
  );
}

export function isStepInputTooLarge(err: unknown): boolean {
  return err instanceof DomainError && err.details?.code === STEP_INPUT_TOO_LARGE;
}

/** What one step's references may fill in, shared by all its fields: four times `outputMax` bytes, or anything where that is 0. */
export class StepInputBudget {
  private readonly max: number;
  private left: number;

  constructor(
    outputMax: number = DEFAULT_STEP_OUTPUT_MAX_BYTES,
    protected readonly where?: string,
  ) {
    this.max = outputMax > 0 ? OUTPUTS_PER_INPUT * outputMax : Infinity;
    this.left = this.max;
  }

  /** `text`, about to be joined into a longer one, once it is counted. */
  takeText(text: string): string {
    // Its UTF-8 bytes are never fewer than its UTF-16 units, so a text past the budget is judged by its length.
    this.left -= text.length > this.left ? text.length : Buffer.byteLength(text);
    if (this.left < 0) throw this.refusal();
    return text;
  }

  /** `value` printed as JSON to be joined into a text; one past the budget is refused before it is printed. */
  takeJson(value: unknown): string {
    return this.takeText(this.print(value, this.left));
  }

  /** `value` with each text in it replaced by `fill(text)`, at any depth, and refused when the whole of it is too large. */
  fill(value: unknown, fill: (text: string) => unknown): unknown {
    if (typeof value === 'string') return fill(value);
    // A value named in many places is one object here, and that many once the input is sent.
    return this.whole(fillTexts(value, fill));
  }

  /** `input`, refused when the whole of it is too large. */
  whole<T>(input: T): T {
    this.check(input, this.max);
    return input;
  }

  protected print(value: unknown, max: number): string {
    this.check(value, max);
    // Symbols and functions print as nothing.
    return JSON.stringify(value) ?? '';
  }

  protected check(value: unknown, max: number): void {
    if (exceeds(value, max)) throw this.refusal();
  }

  protected refusal(): DomainError {
    return stepInputTooLarge(this.max, this.where);
  }
}

function fillTexts(value: unknown, fill: (text: string) => unknown): unknown {
  if (typeof value === 'string') return fill(value);
  if (Array.isArray(value)) return value.map((v) => fillTexts(v, fill));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = fillTexts(v, fill);
    return out;
  }
  return value;
}

/** Whether `value`, stored as JSON, takes more than `max` bytes. */
export const exceeds = (value: unknown, max: number): boolean =>
  max !== Infinity && jsonBytesExceed(value, max);

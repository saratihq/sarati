import { ANSWER_TOO_LARGE } from '../common/capped-text';
import { DomainError } from '../common/domain-error';
import { exceeds, isStepInputTooLarge, StepInputBudget } from './step-input-budget';

/** The code a run refused for what its conditions read in all fails with. */
export const CONDITIONS_TOO_LARGE = 'run_conditions_too_large';

/** The most characters all of one run's conditions may read, loop rounds included. */
export const RUN_CONDITION_CHARS = 100_000_000;

/** What judging one condition counts as at the least, in characters read, however little it compares. */
export const CHARS_PER_CONDITION = 25;

/** What listing one key of an object counts as, in characters read. */
export const CHARS_PER_KEY = 10;

// Text only copied, compared or searched for something short is read at least this many times as fast.
const SKIMMED_PER_CHAR = 10;

/** A condition refused for what its run's conditions read in all; `where` names the If, switch or loop. */
export function conditionsTooLarge(where?: string): DomainError {
  return new DomainError(
    `${where ? `${where}: the` : 'The'} conditions of this run compare too much data in all, loop rounds included: more than ${RUN_CONDITION_CHARS / 1e6} million characters. Compare a smaller field, or fewer items.`,
    422,
    { code: CONDITIONS_TOO_LARGE },
  );
}

/** Whether `err` refuses a condition, or a step, for the size of what it reads: the same data is refused again. */
export function isTooLargeToRead(err: unknown): boolean {
  const code = err instanceof DomainError ? err.details?.code : undefined;
  return isStepInputTooLarge(err) || code === CONDITIONS_TOO_LARGE || code === ANSWER_TOO_LARGE;
}

/** What all of one run's conditions may still read, counted in glue, and the size of each value they printed. */
export class RunConditions {
  readonly sizes = new WeakMap<object, number>();

  constructor(public left: number = RUN_CONDITION_CHARS) {}
}

/** One If's, switch's or while round's input budget, which also counts all it reads against its run's; without a run, only the first. */
export class ConditionBudget extends StepInputBudget {
  // What the condition being judged may still read before it counts for more than the least one does.
  private covered = 0;

  constructor(
    private readonly run: RunConditions = new RunConditions(Infinity),
    outputMax?: number,
    where?: string,
  ) {
    super(outputMax, where);
  }

  /** Count one condition, about to be judged, as the least one counts: what it reads counts once it is more than that. */
  begin(): void {
    this.covered = 0;
    this.read(CHARS_PER_CONDITION);
    this.covered = CHARS_PER_CONDITION;
  }

  /** Count `chars` about to be read one by one. */
  read(chars: number): void {
    const covered = Math.min(chars, this.covered);
    this.covered -= covered;
    this.run.left -= chars - covered;
    if (this.run.left < 0) throw conditionsTooLarge(this.where);
  }

  /** Count `chars` about to be copied, compared or searched for something short: a tenth of them. */
  skim(chars: number): void {
    this.read(1 + Math.floor(chars / SKIMMED_PER_CHAR));
  }

  /** `value` with each text in it filled in, each counted first: in full where it may hold a reference. */
  override fill(value: unknown, fill: (text: string) => unknown): unknown {
    return super.fill(value, (text) => {
      if (text.includes('{{')) this.read(text.length);
      else this.skim(text.length);
      return fill(text);
    });
  }

  /** `value` as JSON, counted by its bytes; one over `max`, or over what the run has left, is refused before it is printed. */
  override print(value: unknown, max = Infinity): string {
    const { sizes } = this.run;
    const left = this.run.left + this.covered;
    const known = sizes.get(value as object);
    const most = Math.min(max, left);
    if (known === undefined ? exceeds(value, most) : known > most) {
      throw max <= left ? this.refusal() : conditionsTooLarge(this.where);
    }
    const text = JSON.stringify(value) ?? '';
    const bytes = known ?? Buffer.byteLength(text);
    if (value !== null && typeof value === 'object') sizes.set(value, bytes);
    this.read(bytes);
    return text;
  }

  override takeText(text: string): string {
    this.skim(text.length);
    return super.takeText(text);
  }

  // A list or object written out in the condition is read whole but never printed, so a bigint in it is no error.
  protected override check(filled: unknown, max: number): void {
    super.check(filled, max);
    const json = JSON.stringify(filled, (_key, v: unknown) => (typeof v === 'bigint' ? String(v) : v)) ?? '';
    this.read(Buffer.byteLength(json));
  }
}

const MAX_WARNINGS_PER_STEP = 20;
const MAX_WARNING_CHARS = 200;

const cut = (text: string): string =>
  text.length <= MAX_WARNING_CHARS
    ? text
    : `${text.slice(0, MAX_WARNING_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;

/** The non-fatal warnings of a run's steps: the first of each step's, cut short, and how many more it had. */
export class StepWarnings {
  private readonly byStep = new Map<string, { kept: string[]; more: number }>();

  /** Adds `warnings` to a step's and returns the ones it keeps. */
  add(stepKey: string, warnings: readonly string[]): string[] {
    const step = this.byStep.get(stepKey) ?? { kept: [], more: 0 };
    const added = warnings.slice(0, MAX_WARNINGS_PER_STEP - step.kept.length).map(cut);
    step.kept.push(...added);
    step.more += warnings.length - added.length;
    this.byStep.set(stepKey, step);
    return added;
  }

  /** What a step's row and its trace entry show. */
  of(stepKey: string): string[] {
    const step = this.byStep.get(stepKey);
    if (!step) return [];
    return step.more > 0 ? [...step.kept, `and ${step.more.toLocaleString('en-US')} more`] : [...step.kept];
  }
}

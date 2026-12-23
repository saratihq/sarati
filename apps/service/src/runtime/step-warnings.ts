import { cutText } from '../common/whole-json';

const MAX_WARNINGS_PER_STEP = 20;
const MAX_WARNING_CHARS = 200;
const MAX_NAME_CHARS = 80;

/** `text`, or as much of its start as `max` characters hold, with an ellipsis. */
export const cut = (text: string, max = MAX_WARNING_CHARS): string =>
  text.length <= max ? text : `${cutText(text, max - 1)}…`;

/** The start of a step's name, as words about the step say it. */
export const nameSaid = (name: string): string => cut(name, MAX_NAME_CHARS);

/** The non-fatal warnings of a run's steps: the first of each step's, cut short, and how many more it had. */
export class StepWarnings {
  private readonly byStep = new Map<string, { kept: string[]; more: number }>();

  /** Adds `warnings` to a step's and returns the ones it keeps. */
  add(stepKey: string, warnings: readonly string[]): string[] {
    const step = this.byStep.get(stepKey) ?? { kept: [], more: 0 };
    const added = warnings.slice(0, MAX_WARNINGS_PER_STEP - step.kept.length).map((warning) => cut(warning));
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

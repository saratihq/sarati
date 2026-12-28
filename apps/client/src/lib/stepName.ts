import { formatCount } from "@/lib/format";

/** The most characters a saved step's name may have: the service's `MAX_STEP_NAME` (compose/author-validation.ts). */
export const MAX_STEP_NAME = 200;

/** What keeps `name` from being saved as a step's; null when nothing does. */
export function stepNameProblem(name: unknown): string | null {
  if (typeof name !== "string" || name.length <= MAX_STEP_NAME) return null;
  return `A step's name can have at most ${MAX_STEP_NAME} characters. This one has ${formatCount(name.length)}.`;
}

const SHORT = 20;

/** `name` where little room is left. */
export function shortStepName(name: string): string {
  const chars = [...name];
  return chars.length > SHORT ? `${chars.slice(0, SHORT - 1).join("").trimEnd()}…` : name;
}

/** `name` for a step the editor makes: as much of its start as may be saved, no character cut in half. */
export function nameForNewStep(name: string): string {
  return name.slice(0, MAX_STEP_NAME).replace(/[\uD800-\uDBFF]$/, "");
}

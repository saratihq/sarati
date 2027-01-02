import { ApiError, type RefusedKey, type RunStepInfo } from "@/api/client";

/** What follows on a refusal once its key was replaced. */
export const REPLACED_SINCE = "It has been replaced since.";

/** What the owner of a refused key reads: whose it is, or once it was replaced, that it was the one used here. */
export function refusedKeyText({ app, account, trouble, replaced }: RefusedKey): string {
  if (trouble === "unreadable") {
    if (replaced) return `The ${app} key used here could no longer be read.`;
    return account ? `The ${app} key of ${account} can no longer be read.` : `Your ${app} key can no longer be read.`;
  }
  if (replaced) return `${app} refused the key used here.`;
  return account ? `${app} refused the key of ${account}.` : `${app} refused your key.`;
}

/** The key a failed test was refused for, told to its owner only. */
export function refusedKeyIn(e: unknown): RefusedKey | null {
  const body = e instanceof ApiError ? (e.body as { refused_key?: RefusedKey | null } | null | undefined) : null;
  return body?.refused_key ?? null;
}

const endingStep = (steps: RunStepInfo[]): RunStepInfo | undefined =>
  steps.find((step) => step.status === "error" && !step.continued);

/** The key of the step that ended a run, told to its owner only. */
export function refusedKeyOf(steps: RunStepInfo[]): RefusedKey | null {
  return endingStep(steps)?.refused_key ?? null;
}

/** Whether a run ended for a refused key, whoever's it is. */
export const endedByKey = (steps: RunStepInfo[]): boolean => endingStep(steps)?.fix === "key";

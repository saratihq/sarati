import type { StepCallableEnvironment, UncallableReason } from "@/api/client";

type FailingReason = Exclude<UncallableReason, "not_live">;

const REASONS: Record<FailingReason, { short: string; because: (there: string) => string }> = {
  switched_off: {
    short: "it is switched off",
    because: () => "that workflow is switched off. Switch it on to call it.",
  },
  waits_for_event: {
    short: "it waits for an event",
    because: (there) => `that workflow's live version${there} has a Wait for event step, and a called workflow can't pause for an approval or an event.`,
  },
  cannot_run: {
    short: "its live version can't run",
    because: (there) => `that workflow's live version${there} can't run. Open it and run it to see why.`,
  },
  not_callable: {
    short: "its live version there isn't callable",
    because: (there) => `that workflow's live version${there} has no "Called by another workflow" trigger with a name and description.`,
  },
};

const FAILING = Object.keys(REASONS) as FailingReason[];

/** What a step's workflow picker says of one workflow. */
export interface StepCallability {
  /** Whether a step can call it in at least one environment. */
  callable: boolean;
  /** What follows its name in the list; null when nothing fails where it is live. */
  note: string | null;
  /** Where a step calling it fails and why, a sentence per reason. */
  failures: string[];
  /** Where it isn't live yet, while a step can call it somewhere else. */
  notLive: string | null;
}

const namesText = (names: string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Where a step can call a workflow, from what each environment's live version makes of the call. */
export function stepCallability(environments: StepCallableEnvironment[]): StepCallability {
  const where = (reason: UncallableReason | null) => environments.filter((e) => e.unavailable === reason).map((e) => e.environment);
  const callable = where(null).length > 0;
  const failing = FAILING.map((reason) => ({ ...REASONS[reason], in: where(reason) })).filter((group) => group.in.length > 0);
  const everywhere = !callable && failing.length === 1;
  const failures = failing.map((group) =>
    everywhere ? `This step will fail: ${group.because("")}` : `This step will fail in ${namesText(group.in)}: ${group.because(" there")}`,
  );
  const notLive = where("not_live");
  return {
    callable,
    note: noteText(callable, failing),
    failures,
    notLive: callable && notLive.length > 0 ? `Not live in ${namesText(notLive)} yet, so a run there fails at this step.` : null,
  };
}

function noteText(callable: boolean, failing: Array<{ short: string; in: string[] }>): string | null {
  if (failing.length === 0) return null;
  if (!callable) return `can't be called: ${failing[0].short}`;
  const places = `fails in ${namesText(failing.flatMap((group) => group.in))}`;
  return failing.length === 1 ? `${places}: ${failing[0].short}` : places;
}

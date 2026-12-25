import type { RunDetail, RunStepInfo } from "@/api/client";

/** What a run that is still going has done, in the words the question before a cancel uses. */
export interface RunSoFar {
  /** Each step that finished, once by name, with how often. */
  done: string[];
  /** Steps that had begun and may still finish. */
  underWay: string[];
  /** Waits for a decision, which close without one. */
  closing: string[];
  /** Workflows it is calling, which stop with it. */
  calling: string[];
}

function named(steps: RunStepInfo[]): string[] {
  const times = new Map<string, number>();
  for (const step of steps) {
    const name = step.name || step.node_id;
    times.set(name, (times.get(name) ?? 0) + 1);
  }
  return [...times].map(([name, n]) => (n > 1 ? `${name} (${n} times)` : name));
}

export function runSoFar({ steps, calls }: Pick<RunDetail, "steps" | "calls">): RunSoFar {
  return {
    done: named(steps.filter((s) => !s.withheld && (s.status === "completed" || s.status === "success"))),
    underWay: named(steps.filter((s) => s.status === "running" && !s.waiting)),
    closing: named(steps.filter((s) => s.waiting && s.waiting.kind !== "timer")),
    calling: (calls ?? [])
      .filter(({ status }) => status === "running" || status === "waiting")
      .map((call) => call.workflow_name ?? "another workflow"),
  };
}

/** The first few of `names`, and how many are left out. */
export function firstFew(names: string[], most = 5): string[] {
  const left = names.length - most;
  return left > 1 ? [...names.slice(0, most), `and ${left} more`] : names;
}

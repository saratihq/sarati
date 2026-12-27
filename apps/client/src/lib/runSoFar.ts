import type { RunDetail, RunStepInfo } from "@/api/client";

/** Whether a run or a step of one goes on or waits. */
export function isActive(status: string): boolean {
  return status === "running" || status === "waiting";
}

/** What a run that is still going has done, in the words the question before a cancel uses. */
export interface RunSoFar {
  /** Each step that finished, once by name, with how often; none a test run replayed. */
  done: string[];
  /** Steps that failed, whether the run goes on from them or only lets its other branches finish. */
  failed: string[];
  /** Whether a step was replayed from its pinned output. */
  replayed: boolean;
  /** Steps that have begun, but for those that only wait for a workflow in `calling`. */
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

export function runSoFar({ steps, calls = [] }: Pick<RunDetail, "steps" | "calls">): RunSoFar {
  const open = calls.filter((call) => isActive(call.status));
  // An AI Agent's call carries a longer key than its step, which has done things of its own.
  const callers = new Set(open.map((call) => call.step_key));
  const finished = steps.filter((s) => !s.withheld && (s.status === "completed" || s.status === "success"));
  return {
    done: named(finished.filter((s) => !s.pinned)),
    failed: named(steps.filter((s) => s.status === "error")),
    replayed: finished.some((s) => s.pinned),
    underWay: named(steps.filter((s) => s.status === "running" && !s.waiting && !callers.has(s.step_key))),
    closing: named(steps.filter((s) => s.waiting && s.waiting.kind !== "timer")),
    calling: open.map((call) => call.workflow_name ?? "another workflow"),
  };
}

/** The first few of `names`, and how many are left out. */
export function firstFew(names: string[], most = 5): string[] {
  const left = names.length - most;
  return left > 1 ? [...names.slice(0, most), `and ${left} more`] : names;
}

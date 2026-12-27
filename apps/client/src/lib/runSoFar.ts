import type { RunDetail, RunStepInfo } from "@/api/client";

/** Whether a run or a step of one goes on or waits. */
export function isActive(status: string): boolean {
  return status === "running" || status === "waiting";
}

/** Steps or workflows of one name, and how many. */
export interface Named {
  name: string;
  times: number;
}

/** What a run that is still going has done, in the words the question before a cancel uses. */
export interface RunSoFar {
  /** Each step that finished; none a test run replayed. */
  done: Named[];
  /** Steps that failed, whether the run goes on from them or only lets its other branches finish. */
  failed: Named[];
  /** Whether a step was replayed from its pinned output. */
  replayed: boolean;
  /** Steps that have begun, but for those that only wait for a workflow in `calling`. */
  underWay: Named[];
  /** Steps that wait, for a decision or for a time. */
  waiting: Named[];
  /** Workflows it is calling, which stop with it. */
  calling: Named[];
}

function named(names: string[]): Named[] {
  const times = new Map<string, number>();
  for (const name of names) times.set(name, (times.get(name) ?? 0) + 1);
  return [...times].map(([name, n]) => ({ name, times: n }));
}

const stepsNamed = (steps: RunStepInfo[]): Named[] => named(steps.map((step) => step.name || step.node_id));

export function runSoFar({ steps, calls = [] }: Pick<RunDetail, "steps" | "calls">): RunSoFar {
  const open = calls.filter((call) => isActive(call.status));
  // An AI Agent's call carries a longer key than its step, which has done things of its own.
  const callers = new Set(open.map((call) => call.step_key));
  const finished = steps.filter((s) => !s.withheld && (s.status === "completed" || s.status === "success"));
  return {
    done: stepsNamed(finished.filter((s) => !s.pinned)),
    failed: stepsNamed(steps.filter((s) => s.status === "error")),
    replayed: finished.some((s) => s.pinned),
    underWay: stepsNamed(steps.filter((s) => s.status === "running" && !s.waiting && !callers.has(s.step_key))),
    waiting: stepsNamed(steps.filter((s) => s.waiting)),
    calling: named(open.map((call) => call.workflow_name ?? "another workflow")),
  };
}

/** The first few of `all`, and how many are left out. */
export function firstFew<T>(all: T[], most = 5): { shown: T[]; left: number } {
  const left = all.length - most;
  return left > 1 ? { shown: all.slice(0, most), left } : { shown: all, left: 0 };
}

import { describe, expect, it } from "vitest";
import type { RunStepInfo } from "@/api/client";
import { firstFew, runSoFar } from "@/lib/runSoFar";

const step = (name: string, status: string, over: Partial<RunStepInfo> = {}): RunStepInfo => ({
  step_key: `${name}-${Math.random()}`,
  node_id: name.toLowerCase(),
  name,
  status,
  ...over,
});

describe("what a run has done so far", () => {
  it("names each finished step once, a loop's with how often it ran, and none that failed or was held back", () => {
    const steps = [
      step("Get guests", "completed"),
      step("Send invite", "completed"),
      step("Send invite", "completed"),
      step("Send invite", "running"),
      step("Tell Slack", "error"),
      step("Add row", "completed", { withheld: { method: "POST" } as never }),
      step("Unnamed", "completed", { name: null }),
    ];
    expect(runSoFar({ steps }).done).toEqual(["Get guests", "Send invite (2 times)", "unnamed"]);
    expect(runSoFar({ steps }).underWay).toEqual(["Send invite"]);
  });

  it("closes a wait for a decision, answered or not, and says nothing of a timer", () => {
    const steps = [
      step("Ask Maya", "waiting", { waiting: { kind: "event", until: null } }),
      step("Ask Tom", "running", { waiting: { kind: "decided", until: null } }),
      step("Wait 3 days", "waiting", { waiting: { kind: "timer", until: null } }),
    ];
    expect(runSoFar({ steps })).toEqual({ done: [], underWay: [], closing: ["Ask Maya", "Ask Tom"], calling: [] });
  });

  it("names the workflows it is calling, and none that has ended", () => {
    const call = (workflow_name: string | null, status: string) => ({ run_id: "r", step_key: "s", workflow_id: "w", workflow_name, status });
    const calls = [call("Clean up", "running"), call(null, "waiting"), call("Look up", "completed")];
    expect(runSoFar({ steps: [], calls }).calling).toEqual(["Clean up", "another workflow"]);
  });

  it("cuts a long list, but never to say that one more is left", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    expect(firstFew(names)).toEqual(["a", "b", "c", "d", "e", "and 2 more"]);
    expect(firstFew(names.slice(0, 6))).toEqual(names.slice(0, 6));
  });
});

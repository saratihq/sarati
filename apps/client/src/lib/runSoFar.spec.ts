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
    expect(runSoFar({ steps })).toMatchObject({ done: [], underWay: [], closing: ["Ask Maya", "Ask Tom"], calling: [] });
  });

  it("counts no step a test run replayed as done, nor one that failed, whether or not the run goes on from it", () => {
    const steps = [step("Get guests", "completed", { pinned: true }), step("Tell Slack", "error", { continued: true }), step("Add row", "error", { continued: false })];
    expect(runSoFar({ steps })).toMatchObject({ done: [], failed: ["Tell Slack", "Add row"], replayed: true });
    expect(runSoFar({ steps: [step("Get guests", "completed", { pinned: false })] })).toMatchObject({ done: ["Get guests"], failed: [], replayed: false });
  });

  it("names the workflows it is calling and none that has ended, each in place of the step that calls it, though not of an agent", () => {
    const call = (step_key: string, workflow_name: string | null, status: string) => ({ run_id: "r", step_key, workflow_id: "w", workflow_name, status });
    const steps = [
      step("Call clean up", "running", { step_key: "each#0/clean" }),
      step("Call clean up", "running", { step_key: "each#1/clean" }),
      step("Write emails", "running", { step_key: "agent" }),
      step("Call look up", "running", { step_key: "look" }),
    ];
    const calls = [
      call("each#0/clean", "Clean up", "running"),
      call("each#1/clean", null, "waiting"),
      call("agent#2:tool:c1", "Find address", "running"),
      call("look", "Look up", "completed"),
    ];
    expect(runSoFar({ steps, calls })).toMatchObject({
      underWay: ["Write emails", "Call look up"],
      calling: ["Clean up", "another workflow", "Find address"],
    });
  });

  it("cuts a long list, but never to say that one more is left", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    expect(firstFew(names)).toEqual(["a", "b", "c", "d", "e", "and 2 more"]);
    expect(firstFew(names.slice(0, 6))).toEqual(names.slice(0, 6));
  });
});

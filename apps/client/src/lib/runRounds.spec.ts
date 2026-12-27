import { describe, expect, it } from "vitest";
import type { RunStepInfo } from "@/api/client";
import {
  endedInARound,
  endedTheRun,
  foldRounds,
  goesOn,
  progressIn,
  roundNumbered,
  roundsAround,
  roundsInOrder,
  roundsSaid,
  roundsThatFailed,
  tookMs,
  type Progress,
  type RunLoop,
} from "@/lib/runRounds";

const at = (second: number) => new Date(Date.UTC(2026, 11, 25, 9, 0, second)).toISOString();
const step = (step_key: string, over: Partial<RunStepInfo> = {}): RunStepInfo => ({
  step_key,
  node_id: step_key.slice(step_key.lastIndexOf("/") + 1),
  status: "completed",
  started_at: at(1),
  finished_at: at(2),
  ...over,
});
const failed = (step_key: string, over: Partial<RunStepInfo> = {}) => step(step_key, { status: "error", error: "no", ...over });
const loopOf = (...steps: RunStepInfo[]) => foldRounds(steps).find((item) => item.kind === "loop") as RunLoop;

const DONE: Progress = { live: false, over: true };
const STOPPED: Progress = { live: false, over: false };
const LIVE: Progress = { live: true, over: false };

describe("what a run that completed went past", () => {
  const names = { each: "Each order", mail: "Each mail" };

  it("is the rounds in which a step failed, by the loop's name, and by its id where that isn't known", () => {
    const one = [step("each#0/get"), failed("each#1/get"), failed("each#1/log"), step("each#2/get")];
    expect(roundsThatFailed(one, names)).toBe('1 round of "Each order" failed');
    expect(roundsThatFailed(one)).toBe('1 round of "each" failed');
    const more = [...one, failed("each#2/mail#0/send"), failed("mail#4/send")];
    expect(roundsThatFailed(more, names)).toBe('2 rounds of "Each order" and 1 round of "Each mail" failed');
  });

  it("is nothing where no round failed, nor where a step outside a loop did", () => {
    expect(roundsThatFailed([step("each#0/get"), failed("send")], names)).toBeNull();
  });
});

describe("where a step ran", () => {
  it.each([
    ["get", []],
    ["each#0/send", [["each", 0]]],
    ["each#12/line#3/send", [["each", 12], ["each#12/line", 3]]],
    ["get#error/each#2/send", [["get#error/each", 2]]],
    ["both|1/each#2/send", [["both|1/each", 2]]],
    ["each#4/send#error/tell", [["each", 4]]],
  ])("%s", (key, rounds) => {
    expect(roundsAround(step(key)).map((r) => [r.key, r.round])).toEqual(rounds);
  });

  it("is read past a step id that has a slash or a round of its own in it", () => {
    expect(roundsAround({ step_key: "each#1/a#2/b", node_id: "a#2/b" }).map((r) => r.key)).toEqual(["each"]);
  });
});

describe("a run's steps, folded", () => {
  it("leave a run without a loop as it was, in its order", () => {
    const steps = [step("a"), step("b#error/c"), step("b")];
    expect(foldRounds(steps)).toEqual(steps.map((s) => ({ kind: "step", step: s })));
  });

  it("have each loop once, where its first step stands, with its steps by round and a loop inside in its own round", () => {
    const items = foldRounds([
      step("get"),
      step("each#0/look"),
      step("each#1/look"),
      step("post"),
      step("each#1/line#0/check"),
      step("each#1/line#1/check"),
    ]);
    expect(items.map((item) => (item.kind === "loop" ? item.key : item.step.step_key))).toEqual(["get", "each", "post"]);
    const each = items[1] as RunLoop;
    expect([each.begun, [...each.rounds.keys()]]).toEqual([2, [0, 1]]);
    const [look, line] = each.rounds.get(1)!.items;
    expect(look).toMatchObject({ kind: "step", step: { step_key: "each#1/look" } });
    expect(line).toMatchObject({ kind: "loop", key: "each#1/line", id: "line", begun: 2 });
  });

  it("say of a round and of its loops what failed deep inside, and how long it took from the first start to the last end", () => {
    const each = loopOf(
      step("each#0/a", { started_at: at(5), finished_at: at(6) }),
      failed("each#0/line#2/check", { started_at: at(3), finished_at: at(9) }),
      step("each#1/a", { started_at: at(10), finished_at: at(20) }),
    );
    expect(each.failed.map((s) => s.step_key)).toEqual(["each#0/line#2/check"]);
    expect(each.rounds.get(0)!.failed).toHaveLength(1);
    expect(each.rounds.get(1)!.failed).toHaveLength(0);
    expect([tookMs(each.rounds.get(0)!), tookMs(each)]).toEqual([6000, 17_000]);
  });

  it("give no length to a round still at work", () => {
    expect(tookMs(loopOf(step("each#0/a", { status: "running", finished_at: null })))).toBeNull();
  });
});

describe("what is said of a loop's rounds", () => {
  const two = loopOf(step("each#0/a"), step("each#1/a"));
  const said = (loop: RunLoop, total: number | null, progress: Progress, last = false) => roundsSaid(loop, total, progress, last);

  it("is how many it has once the run is through, those in which no step ran too", () => {
    expect(said(two, 10, DONE)).toBe("10 rounds");
    expect(said(two, 10_000, DONE)).toBe("10,000 rounds");
    expect(said(loopOf(step("each#0/a")), 1, DONE)).toBe("1 round");
  });

  it("is how far it got while it goes on, and where the run stopped in it", () => {
    expect(said(two, 10_000, LIVE)).toBe("round 2 of 10,000");
    expect(said(two, 2, LIVE)).toBe("2 rounds");
    expect(said(loopOf(step("each#0/a"), failed("each#1/a")), 10, STOPPED)).toBe("round 2 of 10");
    expect(said(loopOf(step("each#0/a"), failed("each#1/a")), 10, LIVE)).toBe("round 2 of 10");
  });

  it("is what its steps tell where nobody knows how many it has", () => {
    expect(said(two, null, DONE)).toBe("2 rounds");
    expect(said(two, null, LIVE, true)).toBe("round 2");
    expect(said(two, null, LIVE, false)).toBe("2 rounds");
  });

  it("counts a loop in a round that was gone past as through, and in the round at work as it goes", () => {
    expect(progressIn(two, 0, LIVE)).toEqual(DONE);
    expect(progressIn(two, 1, LIVE)).toEqual(LIVE);
    expect(progressIn(two, 1, STOPPED)).toEqual(STOPPED);
  });

  it("never goes on past a failure that ended the run, but does past one the run went on from", () => {
    const ended = loopOf(failed("each#0/a"));
    const wentOn = loopOf(failed("each#0/a", { continued: true }));
    expect([endedTheRun(ended), goesOn(ended, 5, LIVE, true)]).toEqual([true, false]);
    expect([endedTheRun(wentOn), goesOn(wentOn, 5, LIVE, true)]).toEqual([false, true]);
  });
});

describe("the order of a loop's rounds", () => {
  it("is those that failed, then those that wait, then those with a warning, then the others, each by number", () => {
    const loop = loopOf(
      step("each#0/a"),
      step("each#1/a", { warnings: ["nothing there"] }),
      failed("each#3/a", { continued: true }),
      step("each#4/a", { status: "waiting", waiting: { kind: "event" } as never, finished_at: null }),
      failed("each#5/a", { continued: true }),
    );
    expect(roundsInOrder(loop, 7)).toEqual([3, 5, 4, 1, 0, 2, 6]);
  });
});

describe("a round asked for by its number", () => {
  it.each([
    ["812", 811],
    ["10,000", 9999],
    [" Round 7 ", 6],
    ["0", null],
    ["ana@example.com", null],
    ["12 Main St", null],
    ["99999999999", null],
  ])("%s", (text, round) => {
    expect(roundNumbered(text)).toBe(round);
  });
});

describe("the round that ended a run", () => {
  const steps = [failed("each#0/a", { continued: true, error: "stop" }), failed("each#1/a", { error: "stop" })];

  it("is the one whose step failed with the run's own error and was not gone past", () => {
    expect(endedInARound(steps, "stop")?.step_key).toBe("each#1/a");
  });

  it("is none for a run that is well, that stopped for another reason, or in a step outside a loop", () => {
    expect(endedInARound(steps, null)).toBeNull();
    expect(endedInARound(steps, "Run limit reached: too many steps")).toBeNull();
    expect(endedInARound([failed("send", { error: "stop" })], "stop")).toBeNull();
  });
});

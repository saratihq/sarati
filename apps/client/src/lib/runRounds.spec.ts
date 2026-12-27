import { describe, expect, it } from "vitest";
import type { RunStepInfo } from "@/api/client";
import {
  endedInARound,
  endedTheRun,
  foldRounds,
  roundNumbered,
  roundsAround,
  roundsInOrder,
  roundsSaid,
  roundsThatFailed,
  standingOf,
  tookMs,
  type RunLoop,
  type RunNow,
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

const now = (over: Partial<RunNow> = {}): RunNow => ({ live: true, busy: false, ended: new Set(), ...over });
const STOPPED = now({ live: false });
const THROUGH = now({ live: false, ended: new Set(["each"]) });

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

  it("is the round a loop asked its condition after, not a step beside the loop", () => {
    const asked = (step_key: string) => ({ step_key, node_id: "poll" });
    expect(roundsAround(asked("poll#3:condition"))).toEqual([{ key: "poll", id: "poll", round: 3 }]);
    expect(roundsAround(asked("each#1/poll#3:condition")).map(({ key, round }) => [key, round])).toEqual([["each", 1], ["each#1/poll", 3]]);
    expect(roundsAround({ step_key: "condition#1:condition", node_id: "condition" })).toEqual([{ key: "condition", id: "condition", round: 1 }]);
    const items = foldRounds([0, 1, 2].map((n) => step(`poll#${n}:condition`, { node_id: "poll", warnings: ["{{get.body.ready}} resolved to nothing"] })));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "loop", begun: 3, warned: true });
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
  const said = (loop: RunLoop, total: number | null, run: RunNow) => roundsSaid(loop, total, standingOf(loop, total, run));

  it("is how many it has once it is through, those in which no step ran too, whatever becomes of the run", () => {
    expect(said(two, 10, THROUGH)).toBe("10 rounds");
    expect(said(two, 10_000, THROUGH)).toBe("10,000 rounds");
    expect(said(loopOf(step("each#0/a")), 1, THROUGH)).toBe("1 round");
    expect(said(two, 10, now({ busy: true, ended: THROUGH.ended }))).toBe("10 rounds");
    expect(said(two, null, THROUGH)).toBe("2 rounds");
  });

  it("is how far it got while a step in it is at work, or nothing is anywhere in the run", () => {
    const atWork = loopOf(step("each#0/a"), step("each#1/a", { status: "running", finished_at: null }));
    expect(said(atWork, 10_000, now({ busy: true }))).toBe("round 2 of 10,000");
    expect(said(atWork, 2, now({ busy: true }))).toBe("round 2 of 2");
    expect(said(two, 10, now())).toBe("round 2 of 10");
    expect(said(two, null, now())).toBe("round 2");
  });

  it("claims no round to be at work while something else is, and no end nobody knows of", () => {
    expect(said(two, 10, now({ busy: true }))).toBe("2 rounds so far");
    expect(said(two, null, now({ busy: true }))).toBe("2 rounds so far");
    expect(said(loopOf(step("each#0/a")), 10, now({ busy: true }))).toBe("1 round so far");
    expect([now({ busy: true }), now()].map((run) => said(two, 2, run))).toEqual(["2 rounds", "2 rounds"]);
  });

  it("is where it stopped only where a step in it failed or never ended, else how many rounds ran", () => {
    const broke = loopOf(step("each#0/a"), failed("each#1/a"));
    expect([STOPPED, now({ busy: true })].map((run) => said(broke, 10, run))).toEqual(["stopped at round 2 of 10", "stopped at round 2 of 10"]);
    expect(said(two, 10_000, STOPPED)).toBe("2 of 10,000 rounds ran");
    const midway = loopOf(step("each#0/a", { finished_at: null }));
    expect([said(midway, null, STOPPED), said(midway, 1, STOPPED)]).toEqual(["stopped at round 1", "stopped at round 1 of 1"]);
    expect(said(two, null, STOPPED)).toBe("2 rounds");
    expect([standingOf(two, null, STOPPED), standingOf(two, 2, STOPPED), said(two, 2, STOPPED)]).toEqual(["cut", "cut", "2 of 2 rounds ran"]);
  });

  it("goes on past a failure the run went on from", () => {
    const wentOn = loopOf(failed("each#0/a", { continued: true }));
    expect([endedTheRun(wentOn), said(wentOn, 5, now())]).toEqual([false, "round 1 of 5"]);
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

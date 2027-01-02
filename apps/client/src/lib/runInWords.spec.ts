import { describe, expect, it } from "vitest";
import type { RunStepInfo } from "@/api/client";
import type { FirstRun } from "@/lib/firstRun";
import { linesOf, resultOf, tellsAfterwards, type ToldLine } from "@/lib/runInWords";

const step = (node_id: string, status = "completed", more: Partial<RunStepInfo> = {}): RunStepInfo => ({ step_key: node_id, node_id, status, ...more });
const round = (node_id: string, n: number, status = "completed", more: Partial<RunStepInfo> = {}) => step(node_id, status, { step_key: `each#${n}/${node_id}`, ...more });
const plan: FirstRun = {
  does: [
    { node_id: "row", says: "Adds a row", did: { says: "Added a row" } },
    { node_id: "post", says: "Sends a message", did: { says: "Sent a message" } },
  ],
  blanks: [],
  addedSteps: false,
  removedSteps: false,
};
const told = (steps: RunStepInfo[], completed: boolean) =>
  linesOf(plan, steps, completed, (id) => id.toUpperCase()).map(({ mark, sentence }) => [mark, sentence.says]);

describe("what a run did, line by line", () => {
  it("is said as done for each step that ran", () => {
    expect(told([step("row"), step("post")], true)).toEqual([["done", "Added a row"], ["done", "Sent a message"]]);
  });

  it("says of a step the run never came to that it didn't run, and only once the run is through", () => {
    expect(told([step("row")], true)).toEqual([["done", "Added a row"], ["not", "“POST” didn't run"]]);
    expect(told([step("row")], false)).toEqual([["done", "Added a row"]]);
  });

  it("doesn't call a step done that failed", () => {
    expect(told([step("row"), step("post", "error")], false)).toEqual([["done", "Added a row"]]);
    expect(told([step("row"), step("post", "error", { continued: true })], true)).toEqual([
      ["done", "Added a row"],
      ["partly", "“POST” failed, and the run went on"],
    ]);
  });

  it("counts a step that ran once per round and failed in some", () => {
    const rounds = [round("row", 0), round("row", 1, "error", { continued: true }), round("row", 2), step("post")];
    expect(told(rounds, true)[0]).toEqual(["partly", "“ROW” failed 1 of 3 times"]);
  });

  it("only counts the rounds of a run that stopped, whose sentence may speak of all of them", () => {
    expect(told([round("row", 0), round("row", 1)], false)).toEqual([["done", "“ROW” ran 2 times"]]);
    expect(told([round("row", 0)], false)).toEqual([["done", "“ROW” ran once"]]);
    expect(told([round("row", 0), round("row", 1)], true)[0]).toEqual(["done", "Added a row"]);
  });

  it("says nothing of a step that never ended, or that a cancel stopped", () => {
    expect(told([step("row", "running")], false)).toEqual([]);
    expect(told([step("row"), step("post", "error", { cancelled: true })], false)).toEqual([["done", "Added a row"]]);
  });

  it("doesn't count the round a cancel stopped as failed", () => {
    const stopped = { ...round("row", 2), status: "error", cancelled: true };
    expect(told([round("row", 0), round("row", 1), stopped], false)).toEqual([["done", "“ROW” ran 2 times"]]);
  });

  it("names a step whose line has no words for afterwards", () => {
    const bare = { ...plan, does: [{ node_id: "row", says: "Adds a row" }] };
    expect(linesOf(bare, [step("row")], true, () => "Add it")[0]!.sentence).toEqual({ says: "“Add it” ran once" });
  });
});

describe("what a run came to", () => {
  const from = { ...plan, result: { says: "It is in your sheet.", from: { node_id: "tally", field: "next" } } };

  const line = (mark: ToldLine["mark"]): ToldLine => ({ mark, nodeId: "row", sentence: { says: "Added a row" } });
  const done = [line("done"), line("done")];

  it("is the text its step returned, whatever became of the lines above it", () => {
    const outputs = { tally: { next: " 50 judged, 10 left: run again. " } };
    expect(resultOf(from, outputs, done)).toBe("50 judged, 10 left: run again.");
    expect(resultOf(from, outputs, [line("partly")])).toBe("50 judged, 10 left: run again.");
  });

  it.each<ToldLine["mark"]>(["partly", "not"])("is nothing instead of the template's own words once a line above is %s", (mark) => {
    expect(resultOf(from, {}, [line("done"), line(mark)])).toBeUndefined();
    expect(resultOf({ ...plan, result: { says: "Your list has its answers." } }, {}, [line(mark)])).toBeUndefined();
  });

  it.each<[string, Record<string, unknown> | undefined]>([
    ["nothing", undefined],
    ["no such step", {}],
    ["no such field", { tally: {} }],
    ["a step that returned a text alone", { tally: "next" }],
    ["null", { tally: null }],
    ["a number", { tally: { next: 3 } }],
    ["an empty text", { tally: { next: " " } }],
    ["a text far too long", { tally: { next: "x".repeat(301) } }],
  ])("is the template's own words for %s", (_, outputs) => {
    expect(resultOf(from, outputs, done)).toBe("It is in your sheet.");
  });

  it("is nothing instead of the template's own words once a step it tells of was taken out", () => {
    expect(resultOf({ ...from, does: [], removedSteps: true }, {}, [])).toBeUndefined();
    expect(resultOf({ ...from, removedSteps: true }, {}, done)).toBeUndefined();
    expect(resultOf({ ...from, removedSteps: true }, { tally: { next: "50 judged." } }, done)).toBe("50 judged.");
  });

  it("is nothing where the template says nothing of it", () => {
    expect(resultOf(plan, {}, done)).toBeUndefined();
  });
});

describe("whether a template tells of its runs", () => {
  it("does with one line for afterwards, or a result", () => {
    expect(tellsAfterwards(plan)).toBe(true);
    const silent = { ...plan, does: [{ node_id: "row", says: "Adds a row" }] };
    expect(tellsAfterwards(silent)).toBe(false);
    expect(tellsAfterwards({ ...silent, result: { says: "Done." } })).toBe(true);
    expect(tellsAfterwards(null)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import type { AgainOffer, AgainVersion } from "@/api/client";
import { goesOnWith, goingOnWords, startingOverWords, whyNotAgain } from "./runAgain";

const PLAIN = { changed: [], added: [], gone: [], asked_again: [] };
const live = (over: Partial<AgainVersion> = {}): AgainVersion => ({
  version_id: "v14",
  version_number: 14,
  live: true,
  goes_on: PLAIN,
  in_the_way: null,
  variables: [],
  cannot_start: null,
  ...over,
});
const done = (...names: string[]) => names.map((name) => ({ name, rounds: null }));
const offer = (over: Partial<AgainOffer> = {}): AgainOffer => ({
  refusal: null,
  versions: [live()],
  done: done("Charge", "Log"),
  from: { name: "Post to Slack", round: null },
  unsure: [],
  called: [],
  agents: [],
  ...over,
});
const goingOn = (over: Partial<AgainOffer> = {}) => {
  const made = offer(over);
  return goingOnWords(made, goesOnWith(made) ?? made.versions[0]);
};
const startingOver = (over: Partial<AgainOffer> = {}) => {
  const made = offer(over);
  return startingOverWords(made, made.versions[0]);
};
const lines = (notes: { text: string; names: string[] }[]) => notes.map(({ text, names }) => [text, ...(names.length > 0 ? [names.join(", ")] : [])].join(" "));

describe("what running a run again says", () => {
  it("going on: where from, and what is done and stays so", () => {
    expect(goingOn()).toEqual({
      title: 'Run again from "Post to Slack"?',
      message: "These 2 steps are done and won't run again:",
      intro: null,
      done: ["Charge", "Log"],
      notes: [],
      twice: [],
    });
    expect(goingOn({ done: done("Charge") }).message).toBe("This step is done and won't run again:");
    expect(goingOn({ done: [] })).toMatchObject({ title: "Run again?", message: "No step is done yet, so every step runs.", done: [] });
  });

  it("starting over: how many steps happen twice, by name, among what may", () => {
    expect(startingOver()).toEqual({
      title: "Run again from the beginning?",
      message: "Every step runs again.",
      intro: null,
      done: [],
      notes: [],
      twice: [{ text: "These 2 happen twice:", names: ["Charge", "Log"] }],
    });
    expect(lines(startingOver({ done: done("Charge") }).twice)).toEqual(["This one happens twice: Charge"]);
    expect(startingOver({ done: [] }).twice).toEqual([]);
  });

  it("a loop's rounds and an AI Agent's calls are counted as such", () => {
    const over = { done: [{ name: "Each order", rounds: 1999 }], from: { name: "Send", round: 2000 }, agents: [{ name: "Support agent", parts: ["Create ticket", "Send invite"] }] };
    const names = ["1,999 rounds of Each order", 'Create ticket and Send invite by "Support agent"'];
    expect(goingOn(over)).toMatchObject({ title: "Run again from round 2,000?", message: "This is done and won't run again:", done: names });
    expect(startingOver(over).twice).toEqual([{ text: "This happens twice:", names }]);
  });

  it("what may have worked: the app where it is one to look at, else the step", () => {
    const unsure = [
      { name: "Post to Slack", app: "Slack", no_answer: true },
      { name: "Call the shop", app: "HTTP", no_answer: true },
      { name: "Send receipt", app: "Gmail", no_answer: false },
      { name: "Ask the agent", app: null, no_answer: true },
    ];
    const said = [
      "Slack didn't answer, but it may have worked. Look there first.",
      '"Call the shop" got no answer, but it may have worked. Check that first.',
      '"Send receipt" may have worked before it failed. Check that first.',
      '"Ask the agent" may have worked before it failed. Check that first.',
    ];
    expect(lines(goingOn({ unsure }).twice)).toEqual(said);
    expect(lines(startingOver({ unsure }).twice).slice(1)).toEqual(said);
  });

  it("a called workflow starts over, and its steps that are done happen twice", () => {
    const called = [{ name: "Send receipt", parts: ["Make PDF", "Mail it"] }];
    expect(lines(goingOn({ called }).twice)).toEqual(['"Send receipt" starts over. These run twice: Make PDF, Mail it']);
    expect(lines(startingOver({ called }).twice)[1]).toBe('Also twice, inside "Send receipt": Make PDF, Mail it');
  });

  it("what else is different is no warning", () => {
    const goes_on = { changed: ["Charge"], added: ["Tell Nina"], gone: ["Old"], asked_again: ["Ask Nina"] };
    const versions = [live({ goes_on, variables: ["channel"] })];
    const { notes, twice } = goingOn({ versions });
    expect(twice).toEqual([]);
    expect(lines(notes)).toEqual([
      '"Charge" was changed since. It keeps its old result.',
      "Added since, will run too: Tell Nina",
      '"Old" is no longer in the workflow.',
      '"Ask Nina" will ask again, because a later step was changed.',
      'Variable "channel" was changed since: the remaining steps use the new value.',
    ]);
    expect(lines(startingOver({ versions }).notes)).toEqual(['Variable "channel" was changed since: the new run uses the new value.']);
  });

  it("the step it stopped at is gone: it goes on after the last one done", () => {
    expect(goingOn({ versions: [live({ goes_on: { ...PLAIN, gone: ["Post to Slack"] } })] }).title).toBe('Run again after "Log"?');
  });

  it("the live version can't go on: why, and the earlier one does", () => {
    const earlier = live({ version_id: "v12", version_number: 12, live: false });
    const saidOf = (why: "changed" | "moved" | "asked_again", step: string) =>
      goingOn({ versions: [live({ goes_on: null, in_the_way: { why, step, rounds: null } }), earlier] });
    expect(saidOf("changed", "Each order")).toMatchObject({
      title: "Run again with v12?",
      message: '"Each order" was changed since, so the live v14 can\'t go on from here.',
      intro: "These 2 steps are done and won't run again:",
    });
    expect(saidOf("moved", "Charge").message).toBe('"Charge" was moved since, so the live v14 can\'t go on from here.');
    expect(saidOf("asked_again", "Ask Nina").message).toBe('The live v14 can\'t go on from here: "Ask Nina" would ask again, but a later loop has begun.');
  });
});

describe("why a run has no button", () => {
  const run = { triggered_by: { id: "u-ada", email: "ada@example.com", name: "Ada" as string | null }, environment: "production" as string | null };
  const why = (refusal: AgainOffer["refusal"], over: Partial<typeof run> = {}) => whyNotAgain(offer({ refusal }), { ...run, ...over });

  it("says what to do next", () => {
    expect(why("no_data")).toBe("This run can't be run again: its data isn't stored. To repeat all of it, start it the way it started before.");
    expect(why("cannot_tell")).toBe("This run can't be run again: it isn't certain which steps are done. Check the apps it uses before you start it anew.");
    expect(why("environment_deleted")).toBe("This run can't be run again: its environment was deleted. Promote the workflow to another one and start it there.");
    expect(why("called")).toBe("Another workflow called this run: run that one again.");
    expect(why("no_promote")).toBe("Only someone who may promote to Production can run this again.");
  });

  it("names whose accounts it uses, where they have a name", () => {
    expect(why("personal")).toBe("Only Ada can run this again: it uses Ada's own accounts.");
    const unnamed = { triggered_by: { ...run.triggered_by, name: null } };
    expect(why("personal", unnamed)).toBe("Only the person who started this run can run it again: it uses their own accounts.");
  });

  it("is nothing where that goes without saying", () => {
    for (const refusal of [null, "no_right", "not_failed", "again", "test"] as const) expect(why(refusal)).toBeNull();
  });
});

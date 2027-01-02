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
  at_work: [],
  versions: [live()],
  done: done("Charge", "Log"),
  failed: [],
  from: { name: "Post to Slack", round: null },
  unsure: [],
  called: [],
  agents: [],
  other_account: [],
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
      { name: "Export", app: "Gmail", no_answer: false, too_large: true },
    ].map((step) => ({ too_large: false, ...step }));
    const said = [
      "Slack didn't answer, but it may have worked. Look there first.",
      '"Call the shop" got no answer, but it may have worked. Check that first.',
      '"Send receipt" may have worked before it failed. Check that first.',
      '"Ask the agent" may have worked before it failed. Check that first.',
      '"Export" worked, but its result was too large to keep. Unless it returns less now, the run stops there again.',
    ];
    expect(lines(goingOn({ unsure }).twice)).toEqual(said);
    expect(lines(startingOver({ unsure }).twice).slice(1)).toEqual(said);
  });

  it("a called workflow starts over, and its steps that are done happen twice", () => {
    const called = [{ name: "Send receipt", parts: ["Make PDF", "Mail it"] }];
    expect(lines(goingOn({ called }).twice)).toEqual(['"Send receipt" starts over. These run twice: Make PDF, Mail it']);
    expect(lines(startingOver({ called }).twice)[1]).toBe('Also twice, inside "Send receipt": Make PDF, Mail it');
  });

  it("a step that failed and led on stays failed, and what of it may have worked is a warning only from the beginning", () => {
    const step = (name: string, may_have_worked: boolean, parts: string[] = []) => ({ name, app: "Stripe", may_have_worked, no_answer: may_have_worked, parts });
    const failed = [step("Charge", true), step("Look up", false), step("Tag", false)];
    const on = goingOn({ done: [], failed });
    expect(on).toMatchObject({ title: 'Run again from "Post to Slack"?', message: null, intro: null, twice: [] });
    expect(lines(on.notes)).toEqual([
      '"Look up" and "Tag" won\'t run again: they failed, and the run went on without them.',
      '"Charge" won\'t run again: it failed, and the run went on without it. It may still have worked, so check that.',
    ]);
    expect(lines(goingOn({ failed: [step("Charge", true), step("Refund", true)] }).notes)).toEqual([
      '"Charge" and "Refund" won\'t run again: they failed, and the run went on without them. They may still have worked, so check that.',
    ]);
    expect(lines(startingOver({ done: [], failed }).twice)).toEqual(["Stripe didn't answer, but it may have worked. Look there first."]);
    const agent = { ...step("Support agent", false, ["Create ticket"]), app: null };
    expect(lines(startingOver({ done: [], failed: [agent] }).twice)).toEqual(['This happens twice, inside "Support agent": Create ticket']);
    expect(lines(startingOver({ failed: [agent] }).twice)).toEqual(["These 2 happen twice: Charge, Log", 'Also twice, inside "Support agent": Create ticket']);
  });

  it("no version can go on: why, whichever it is", () => {
    const stopped = (why: "too_large" | "asked_again", over: Partial<AgainVersion> = {}) =>
      startingOver({ versions: [live({ goes_on: null, in_the_way: { why, step: "Charge", rounds: null }, ...over })] });
    const large = '"Charge" worked, but its result was too large to keep. Unless it returns less now, the run stops there again.';
    expect(stopped("too_large")).toMatchObject({ message: large, intro: "Every step runs again." });
    expect(stopped("too_large", { version_id: null, version_number: null, live: false }).message).toBe(large);
    expect(stopped("asked_again", { version_number: 13, live: false }).message).toBe('V13 can\'t go on from here: "Charge" would ask again, but a later loop has begun.');
  });

  it("nothing is in the way where the live version goes on and only the earlier one can't", () => {
    const earlier = live({ version_id: "v13", version_number: 13, live: false, goes_on: null, in_the_way: { why: "too_large", step: "Charge", rounds: null } });
    expect(goingOn({ versions: [live(), earlier] })).toMatchObject({ message: "These 2 steps are done and won't run again:", intro: null });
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
      '"Ask Nina" will ask again, because something after it was changed.',
      'Variable "channel" was changed since: the remaining steps use the new value.',
    ]);
    expect(lines(startingOver({ versions }).notes)).toEqual(['Variable "channel" was changed since: the new run uses the new value.']);
  });

  it("says of a replaced key that may be another account's whose key did what is done, once anything is", () => {
    const said = ["The key for Stripe was replaced and may be another account's now. What is done there was done with the old key."];
    const other_account = ["Stripe"];
    expect(lines(goingOn({ other_account }).notes)).toEqual(said);
    expect(lines(startingOver({ other_account }).notes)).toEqual(said);
    expect(goingOn({ other_account, done: [] }).notes).toEqual([]);
  });

  it("the step it stopped at is gone: it goes on after the last one done", () => {
    expect(goingOn({ versions: [live({ goes_on: { ...PLAIN, gone: ["Post to Slack"] } })] }).title).toBe('Run again after "Log"?');
  });

  it("the live version can't go on: why, and the earlier one does", () => {
    const earlier = live({ version_id: "v12", version_number: 12, live: false });
    const saidOf = (why: "changed" | "new_value" | "moved" | "asked_again", step: string) =>
      goingOn({ versions: [live({ goes_on: null, in_the_way: { why, step, rounds: null } }), earlier] });
    expect(saidOf("changed", "Each order")).toMatchObject({
      title: "Run again with v12?",
      message: '"Each order" was changed since, so the live v14 can\'t go on from here.',
      intro: "These 2 steps are done and won't run again:",
    });
    expect(saidOf("moved", "Charge").message).toBe('"Charge" was moved since, so the live v14 can\'t go on from here.');
    expect(saidOf("new_value", "Support agent").message).toBe(
      'A variable of "Support agent" was changed since, so the live v14 can\'t go on from here.',
    );
    expect(saidOf("asked_again", "Ask Nina").message).toBe('The live v14 can\'t go on from here: "Ask Nina" would ask again, but a later loop has begun.');
  });
});

describe("why a run has no button", () => {
  const run = { triggered_by: { id: "u-ada", email: "ada@example.com", name: "Ada" as string | null }, environment: "production" as string | null };
  const why = (refusal: AgainOffer["refusal"], over: Partial<typeof run> = {}) => whyNotAgain(offer({ refusal }), { ...run, ...over });

  it("says what to do next", () => {
    expect(why("never_began")).toBe("This run never began. Run the earlier one again.");
    expect(why("no_data")).toBe("This run can't be run again: its data isn't stored. To repeat all of it, start it the way it started before.");
    expect(why("cannot_tell")).toBe("This run can't be run again: it isn't certain which steps are done. Check the apps it uses before you start it anew.");
    const atWork = (...at_work: string[]) => whyNotAgain(offer({ refusal: "at_work", at_work }), run);
    expect(atWork("Ask Ben")).toBe('"Ask Ben" is still working. Once it is done, you can run this again.');
    expect(atWork("Ask Ben", "Mail Nina")).toBe('"Ask Ben" and "Mail Nina" are still working. Once they are done, you can run this again.');
    expect(atWork()).toBe("One step is still working. Once it is done, you can run this again.");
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

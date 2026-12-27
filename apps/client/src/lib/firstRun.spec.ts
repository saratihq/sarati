import { describe, expect, it } from "vitest";
import type { TemplateDetail, TemplateFirstRun } from "@/api/templates";
import { firstRunOf, placeIn, typedIn } from "@/lib/firstRun";

const node = (id: string, node_type: string) => ({ id, node_type, parameters: {} });
const form = node("form", "orchestr:webhook");
const row = node("row", "google_sheets.append_row");
const post = node("post", "slack.send_channel_message");
const doc = (...nodes: unknown[]) => ({ nodes });

const said: TemplateFirstRun = {
  start: { name: "Sara Khan" },
  begins: { says: "Starts with an example lead." },
  does: [
    { node_id: "row", says: "Adds a row" },
    { node_id: "post", says: "Sends a message" },
  ],
  later: "Real forms come in once you publish.",
};
const template = (first_run: TemplateFirstRun | null = said) => ({ workflow: doc(form, row, post), first_run }) as unknown as TemplateDetail;
const lines = (workflow: Record<string, unknown>) => firstRunOf(template(), workflow)?.does.map((d) => d.node_id);

describe("firstRunOf", () => {
  it("is what the template says while its workflow is as it brought it", () => {
    expect(firstRunOf(template(), doc(form, row, post))).toEqual({ ...said, addedSteps: false });
  });

  it("is nothing without a template that says anything", () => {
    expect(firstRunOf(null, doc(form))).toBeNull();
    expect(firstRunOf(template(null), doc(form))).toBeNull();
  });

  it("leaves out the line of a step that is gone, or is another step by now", () => {
    expect(lines(doc(form, post))).toEqual(["post"]);
    expect(lines(doc(form, { ...row, node_type: "http.send_request" }, post))).toEqual(["post"]);
  });

  it("starts with nothing, and says nothing of the start, once the template's trigger is replaced", () => {
    expect(firstRunOf(template(), doc(node("form", "orchestr:schedule"), row, post))).toEqual({ does: said.does, addedSteps: false });
  });

  it("knows a step the template didn't bring, and takes no trigger for one", () => {
    expect(firstRunOf(template(), doc(form, row, post, node("mail", "gmail.send_email")))?.addedSteps).toBe(true);
    expect(firstRunOf(template(), doc({ ...form, id: "trigger", node_type: "orchestr:schedule" }, row, post))?.addedSteps).toBe(false);
  });
});

describe("firstRunOf a template on a schedule", () => {
  const every = (parameters: Record<string, unknown>) => ({ id: "morning", node_type: "orchestr:schedule", parameters });
  const daily = (over: Partial<TemplateFirstRun> = {}) =>
    ({ workflow: doc(every({ cron: "0 8 * * 1-5" }), post), first_run: { does: [], ...over } }) as unknown as TemplateDetail;
  const says = (parameters: Record<string, unknown>, over?: Partial<TemplateFirstRun>) => {
    const { begins, later } = firstRunOf(daily(over), doc(every(parameters), post))!;
    return [begins?.says, later];
  };

  it.each([
    [{ cron: "30 9 * * 1-5", timezone: "Asia/Dubai" }, "9:30 AM", "every Monday to Friday at 9:30 AM, Asia/Dubai"],
    [{ cron: "0 8 1 * *" }, "its schedule", "on the cron schedule 0 8 1 * *, UTC"],
    [{ interval_minutes: 60 }, "its schedule", "every hour"],
    [{}, "its schedule", "every 15 minutes"],
  ])("says by the time that is set now that it doesn't wait, and when it runs later: %j", (parameters, waits, later) => {
    expect(says(parameters)).toEqual([`Runs now, without waiting for ${waits}.`, `Once you publish, it runs ${later}.`]);
  });

  it("leaves the word to a template that has its own", () => {
    expect(says({ cron: "0 8 * * 1-5" }, { begins: { says: "Reads today's stories." }, later: "Then each morning." })).toEqual([
      "Reads today's stories.",
      "Then each morning.",
    ]);
  });

  it("is the only trigger that says something by itself", () => {
    expect(firstRunOf(template({ does: [] }), doc(form, row, post))).toEqual({ does: [], addedSteps: false });
  });

  it("says nothing of a schedule somebody put in the place of the template's trigger", () => {
    expect(firstRunOf(template(), doc(every({ cron: "0 8 * * *" }), row, post))).toEqual({ does: said.does, addedSteps: false });
  });
});

describe("typedIn", () => {
  it.each([
    ["  #sales ", "#sales"],
    ["C012", "C012"],
    ["", null],
    ["{{trigger.tab}}!A:C", null],
    [undefined, null],
    [["C012"], null],
  ])("%j is %j", (value, typed) => expect(typedIn(value)).toBe(typed));
});

describe("placeIn", () => {
  it.each([
    ["Leads!A2:C", "Leads"],
    ["'Q1 leads'!A:C", "Q1 leads"],
    ["'Sara''s list'!A1", "Sara's list"],
    ["Leads", "Leads"],
    ["A2:C", null],
    ["$A$2:$C", null],
    ["B7", null],
    ["2:9", null],
  ])("%j is %j", (typed, place) => expect(placeIn(typed)).toBe(place));
});

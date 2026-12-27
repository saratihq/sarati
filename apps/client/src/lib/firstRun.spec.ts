import { describe, expect, it } from "vitest";
import type { TemplateDetail, TemplateFirstRun } from "@/api/templates";
import { firstRunOf, placeIn, typedIn, unnamedPlace } from "@/lib/firstRun";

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

describe("firstRunOf a canvas that does something else than the template says", () => {
  const named = (id: string, name: string, node_type: string) => ({ ...node(id, node_type), name });
  const each = named("each", "Each lead", "orchestr:loop");
  const ask = named("ask", "Ask Claude", "anthropic.message");
  const inBody = (loop: string, step: string) => ({ source_node_id: loop, source_port: 0, port_type: "main", target_node_id: step });
  const asks = { node_id: "ask", says: "Asks Claude once per lead" };
  const leads = {
    workflow: { ...doc(form, each, ask), edges: [inBody("each", "ask")] },
    first_run: { does: [asks, { node_id: "ask", says: "Spends a little on your key" }] },
  } as unknown as TemplateDetail;
  const says = (edges: unknown[], pinned = {}, ...more: unknown[]) =>
    firstRunOf(leads, { ...doc(form, each, ask, ...more), edges }, pinned)!.does.map((d) => d.says);

  it("leaves the template its words while the step runs where it brought it", () => {
    expect(says([inBody("each", "ask")])).toEqual(["Asks Claude once per lead", "Spends a little on your key"]);
  });

  it("says once that a pinned step, or one in a pinned loop, uses its pinned answer", () => {
    expect(says([inBody("each", "ask")], { ask: true })).toEqual(["“Ask Claude” uses its pinned answer"]);
    expect(says([inBody("each", "ask")], { each: true })).toEqual(["“Each lead” uses its pinned answer"]);
  });

  it("drops the template's count for a step somebody put into another loop, or took out of one", () => {
    const page = named("page", "Each page", "orchestr:loop");
    expect(says([inBody("page", "ask")], {}, page)).toEqual(["“Ask Claude” runs once per round of “Each page”"]);
    expect(says([inBody("page", "each"), inBody("each", "ask")], {}, page)).toEqual(["“Ask Claude” runs once per round of “Each lead”"]);
    expect(says([])).toEqual(["“Ask Claude” runs once"]);
  });
});

describe("unnamedPlace", () => {
  it.each([
    ["C012", "the channel you picked"],
    [undefined, "the channel you picked"],
    ["{{row.channel}}", "the channel an earlier step names"],
    ["#{{ $vars.team }}-{{row.id}}", "the channel an earlier step names"],
    ["{{ $vars.team }}", "the channel a variable names"],
  ])("of a field holding %j is %s", (value, words) => {
    expect(unnamedPlace(value, "the channel you picked")).toBe(words);
  });

  it("has words of its own where the template's say it otherwise", () => {
    expect(unnamedPlace("{{row.channel}}", "your channel")).toBe("the place an earlier step names");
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

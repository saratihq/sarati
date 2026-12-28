import { describe, expect, it } from "vitest";
import type { StepAccount } from "@/api/client";
import type { TemplateDetail, TemplateFirstRun, TemplateSetupNote } from "@/api/templates";
import { firstRunOf, nextAsk, notesOn, placeIn, sameList, typedIn, unnamedPlace } from "@/lib/firstRun";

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
const blank = (node_id: string, field: string, blocks_save = true): TemplateSetupNote => ({ node_id, field, note: `What goes in ${field}.`, blocks_save });
const sheet = blank("row", "spreadsheetId");
const channel = blank("post", "channel");
const template = (first_run: TemplateFirstRun | null = said, setup = [sheet, channel]) =>
  ({ workflow: doc(form, row, post), first_run, setup }) as unknown as TemplateDetail;
const lines = (workflow: Record<string, unknown>) => firstRunOf(template(), workflow)?.does.map((d) => d.node_id);

describe("firstRunOf", () => {
  it("is what the template says while its workflow is as it brought it", () => {
    expect(firstRunOf(template(), doc(form, row, post))).toEqual({ ...said, blanks: [sheet, channel], addedSteps: false, removedSteps: false });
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
    expect(firstRunOf(template(), doc(node("form", "orchestr:schedule"), row, post))).toEqual({ does: said.does, blanks: [sheet, channel], addedSteps: false, removedSteps: false });
  });

  it("has the blanks that must be filled, of the steps still there", () => {
    const some = template(said, [sheet, channel, blank("post", "text", false)]);
    expect(firstRunOf(some, doc(form, row, post))?.blanks).toEqual([sheet, channel]);
    expect(firstRunOf(some, doc(form, { ...row, node_type: "http.send_request" }, post))?.blanks).toEqual([channel]);
  });

  it("knows a step the template didn't bring, and takes no trigger for one", () => {
    expect(firstRunOf(template(), doc(form, row, post, node("mail", "gmail.send_email")))?.addedSteps).toBe(true);
    expect(firstRunOf(template(), doc({ ...form, id: "trigger", node_type: "orchestr:schedule" }, row, post))?.addedSteps).toBe(false);
  });

  it("knows that a step one of its lines tells of is gone", () => {
    expect(firstRunOf(template(), doc(form, row))?.removedSteps).toBe(true);
    expect(firstRunOf(template(), doc(form))?.removedSteps).toBe(true);
    expect(firstRunOf(template(), doc(row, post))?.removedSteps).toBe(false);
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
    setup: [],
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

describe("a line that takes its place from another step", () => {
  const read = (spreadsheetId: string) => ({ id: "read", node_type: "sheets.read_range", parameters: { spreadsheetId } });
  const write = (spreadsheetId: string) => ({ id: "write", node_type: "sheets.update_row", parameters: { spreadsheetId } });
  const where = { node_id: "read", field: "spreadsheetId", unnamed: "your list" };
  const line = { node_id: "write", says: "Writes in {where}", where, did: { says: "Wrote in {where}", where } };
  const copies = { workflow: doc(form, read(""), write("{{read.spreadsheetId}}")), setup: [], first_run: { does: [line] } } as unknown as TemplateDetail;
  const looksIn = (step: unknown, template = copies) => {
    const [told] = firstRunOf(template, doc(form, read("s-1"), step))!.does;
    return [told!.where?.node_id, told!.did?.where?.node_id];
  };

  it("follows that step while its own field is as the template has it", () => {
    expect(looksIn(write("{{read.spreadsheetId}}"))).toEqual(["read", "read"]);
  });

  it.each(["s-2", "", "{{other.spreadsheetId}}"])("names its own once that field is %j", (value) => {
    expect(looksIn(write(value))).toEqual([undefined, undefined]);
  });

  it("follows it where the step has no such field itself", () => {
    const tells = { ...copies, workflow: doc(form, read(""), post), first_run: { does: [{ ...line, node_id: "post" }] } } as unknown as TemplateDetail;
    expect(looksIn({ ...post, parameters: { channel: "C012" } }, tells)).toEqual(["read", "read"]);
  });
});

describe("unnamedPlace", () => {
  it.each([
    ["C012", "the channel you picked"],
    [undefined, "the channel you pick"],
    ["", "the channel you pick"],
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
    ({ workflow: doc(every({ cron: "0 8 * * 1-5" }), post), first_run: { does: [], ...over }, setup: [] }) as unknown as TemplateDetail;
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
    expect(firstRunOf(template({ does: [] }), doc(form, row, post))).toEqual({ does: [], blanks: [sheet, channel], addedSteps: false, removedSteps: false });
  });

  it("says nothing of a schedule somebody put in the place of the template's trigger", () => {
    expect(firstRunOf(template(), doc(every({ cron: "0 8 * * *" }), row, post))).toEqual({ does: said.does, blanks: [sheet, channel], addedSteps: false, removedSteps: false });
  });
});

describe("what firstRunOf keeps of after the run", () => {
  const customer = { id: "customer", node_type: "text.replace", parameters: { text: "Example: a company" } };
  const next = { says: "Save, then publish.", opens: { node_id: "customer", field: "text", label: "Write your own customer" } };
  const after = (over: Partial<TemplateFirstRun> = {}) =>
    ({
      workflow: doc(form, row, customer),
      setup: [],
      first_run: { ...said, does: [], next, result: { says: "It is there.", from: { node_id: "row", field: "note" } }, ...over },
    }) as unknown as TemplateDetail;

  it("is all the template says, on the workflow it brought", () => {
    const run = firstRunOf(after(), doc(form, row, customer))!;
    expect(run.next).toEqual(next);
    expect(run.result).toEqual({ says: "It is there.", from: { node_id: "row", field: "note" } });
  });

  it.each([
    ["its field was changed", { ...customer, parameters: { text: "Bakeries in Ghent" } }],
    ["its field was emptied", { ...customer, parameters: {} }],
    ["its step is another one by now", { ...customer, node_type: "http.send_request" }],
    ["its step is gone", form],
  ])("drops the button once %s, and keeps the words", (_, step) => {
    expect(firstRunOf(after(), doc(form, row, step))!.next).toEqual({ says: next.says, opens: undefined });
  });

  it("keeps what is left to do once it is live", () => {
    const live = "Put the address on your website.";
    expect(firstRunOf(after({ next: { ...next, live } }), doc(form, row, customer))!.next).toEqual({ ...next, live });
  });

  it("keeps a button that names no field for as long as its step is there", () => {
    const opens = { node_id: "customer", label: "Look at it" };
    const changed = { ...customer, parameters: { text: "Bakeries in Ghent" } };
    expect(firstRunOf(after({ next: { opens } }), doc(form, changed))!.next?.opens).toEqual(opens);
  });

  it("falls back on the template's own words for the result once the step it asks is gone", () => {
    expect(firstRunOf(after(), doc(form, customer))!.result).toEqual({ says: "It is there." });
  });

  it("says in our words what a step did that the canvas has do something else", () => {
    const pinned = firstRunOf(after({ does: [{ node_id: "row", says: "Adds a row", did: { says: "Added a row" } }] }), doc(form, { ...row, name: "Add it" }), { row: true })!;
    expect(pinned.does[0]!.did).toEqual({ says: "“Add it” used its pinned answer" });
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

describe("notesOn a step", () => {
  it("are the template's by field, filled in or not, on its own steps alone", () => {
    const some = template(said, [sheet, channel, blank("post", "text", false)]);
    expect([...notesOn(some, post)]).toEqual([["channel", channel.note], ["text", "What goes in text."]]);
    expect(notesOn(some, { ...post, node_type: "discord.send" }).size).toBe(0);
    expect(notesOn(null, post).size).toBe(0);
    expect(notesOn(undefined, post).size).toBe(0);
  });
});

const account = (node_id: string, app: string, state: StepAccount["state"], message: string | null = null) =>
  ({ node_id, app, state, message, connection_id: state === "only" ? "c-1" : null }) as StepAccount;

describe("sameList", () => {
  const steps = ["read", "write", "elsewhere", "other", "none"].map((id) => ({ id }));
  const blanks = steps.map(({ id }) => blank(id, "spreadsheetId"));
  const ofSheets = (id: string, connection_id: string | null = "c-1") => ({ ...account(id, "sheets", "only"), connection_id }) as StepAccount;
  const accounts = { read: ofSheets("read"), write: ofSheets("write"), elsewhere: ofSheets("elsewhere", "c-2"), other: account("other", "drive", "only"), none: ofSheets("none", null) };
  const idsOf = (of: TemplateSetupNote, among = blanks) => sameList(of, steps, accounts, among).map((s) => s.id);

  it("is the same field of the same app, for the same account", () => {
    expect(idsOf(blanks[1]!)).toEqual(["read", "write"]);
    expect(idsOf(blanks[0]!, [blanks[0]!, blank("write", "range")])).toEqual(["read"]);
    expect(idsOf(blanks[3]!)).toEqual(["other"]);
  });

  it("is nobody's while no account is known", () => {
    expect(idsOf(blanks[4]!)).toEqual([]);
    expect(sameList(blanks[0]!, steps, {}, blanks)).toEqual([]);
  });
});

describe("nextAsk", () => {
  const noSheets = account("row", "google-sheets", "none", "Connect it");
  const noSlack = account("post", "slack", "none", "Connect it");
  const sheets = account("row", "google-sheets", "only");
  const slack = account("post", "slack", "only");
  const filled = (spreadsheetId: unknown, to: unknown) => doc(form, { ...row, parameters: { spreadsheetId } }, { ...post, parameters: { channel: to } });
  const asks = (workflow: Record<string, unknown>, ...accounts: StepAccount[]) =>
    nextAsk(workflow, Object.fromEntries(accounts.map((a) => [a.node_id, a])), [sheet, channel]);

  it("goes through the steps in order, at each its account first, then what it leaves blank", () => {
    expect(asks(filled("", ""), noSheets, noSlack)).toEqual({ is: "connect", app: "google-sheets" });
    expect(asks(filled("", ""), sheets, noSlack)).toEqual({ is: "blank", blank: sheet });
    expect(asks(filled("s-1", ""), sheets, noSlack)).toEqual({ is: "connect", app: "slack" });
    expect(asks(filled("s-1", ""), sheets, slack)).toEqual({ is: "blank", blank: channel });
    expect(asks(filled("s-1", "C1"), sheets, slack)).toBeNull();
  });

  it("asks for an account to be picked where there are several", () => {
    const several = account("post", "slack", "several", "You have 2 active accounts");
    expect(asks(filled("s-1", ""), sheets, several)).toEqual({ is: "account", step: several });
  });

  it("asks for no second account in the place of one whose key was refused, but leads to its step", () => {
    const refused: StepAccount = { ...noSlack, refused_key: { connection_id: "c1", app: "Slack", account: null, trouble: "refused", replaced: false, note: null } };
    expect(asks(filled("s-1", ""), sheets, refused)).toEqual({ is: "account", step: refused });
  });

  it("asks for the blanks while no account is known, and takes what an earlier step fills for filled", () => {
    expect(asks(filled(undefined, "C1"))).toEqual({ is: "blank", blank: sheet });
    expect(asks(filled("{{form.sheet}}", "C1"))).toBeNull();
  });

  it("leaves the account of an AI Agent to the agent", () => {
    expect(nextAsk(doc(node("agent", "orchestr:agent")), { agent: account("agent", "claude", "none", "Pick one") }, [])).toBeNull();
  });
});

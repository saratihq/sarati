import { describe, expect, it } from "vitest";
import { canStartARun, holdsData, personIn, receivesAnEvent, runStartOf } from "@/lib/runStart";

const startedBy = (node_type?: string) => ({ nodes: node_type ? [{ id: "start", node_type, metadata: { trigger: true } }] : [] });

describe("what starts a workflow", () => {
  it.each(["orchestr:webhook", "orchestr:chat", "orchestr:tool_trigger", "gmail.gmail_new_email_received"])("brings an event: %s", (type) => {
    expect(receivesAnEvent(startedBy(type))).toBe(true);
  });

  it.each(["orchestr:trigger", "orchestr:schedule", undefined])("brings none: %s", (type) => {
    expect(receivesAnEvent(startedBy(type))).toBe(false);
  });

  it("is nothing without a workflow", () => {
    expect(receivesAnEvent(null)).toBe(false);
  });
});

it.each([
  [undefined, false, false],
  [null, false, false],
  [{}, false, false],
  [[], false, false],
  ["ping", true, false],
  [["a"], true, false],
  [{ a: 1 }, true, true],
])("%j holds data: %s, and starts a run: %s", (sample, holds, starts) => {
  expect(holdsData(sample)).toBe(holds);
  expect(canStartARun(sample)).toBe(starts);
});

describe("what a run starts with", () => {
  const [webhook, byHand] = [startedBy("orchestr:webhook"), startedBy("orchestr:trigger")];
  const [sample, example] = [{ mine: 1 }, { theirs: 1 }];
  it.each([
    ["the sample before the template's example", webhook, sample, example, { is: "sample", event: sample }],
    ["the example where the sample can't start one", webhook, "ping", example, { is: "example", event: example }],
    ["an empty event with neither", webhook, undefined, undefined, { is: "empty", event: {} }],
    ["the example by hand too, where the template has one", byHand, sample, example, { is: "example", event: example }],
    ["nothing by hand", byHand, sample, undefined, null],
  ])("is %s", (_, doc, given, brought, start) => {
    expect(runStartOf(doc, given, brought)).toEqual(start);
  });
});

describe("whose data an event holds", () => {
  it.each([
    [{ body: { from: "Omar Haddad <omar@acme.com>" }, name: "Omar" }, "omar@acme.com"],
    [{ deep: { mail: "deep@acme.com" }, email: "top@acme.com" }, "top@acme.com"],
    [{ first_name: " Omar ", customer: { name: "Haddad" } }, "Omar"],
    [{ list: [null, { fullName: "Lea" }] }, "Lea"],
    ["omar@acme.com", null],
    [{ name: "  ", file_name: "a.pdf", handle: "@omar" }, null],
    [{ note: `${"x".repeat(400)} omar@acme.com` }, null],
    [null, null],
  ])("%j: %s", (event, person) => {
    expect(personIn(event)).toBe(person);
  });

  it("is looked for near the top only, however much there is", () => {
    expect(personIn({ rows: [...Array.from({ length: 600 }, () => ({})), { email: "last@acme.com" }] })).toBeNull();
  });
});

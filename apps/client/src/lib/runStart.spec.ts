import { describe, expect, it } from "vitest";
import { canStartARun, holdsData, personIn, receivesAnEvent } from "@/lib/runStart";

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

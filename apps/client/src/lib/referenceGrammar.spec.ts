import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { lookUp, pathsIn, REFERENCE, stepsOnPath } from "@/lib/referenceGrammar";

interface Case {
  says: string;
  text: string;
  names: string[];
  value?: unknown;
  missing?: true;
  refused?: string;
}

// The service's own list, not a copy of it: the editor must read each reference as a run does.
const CASES = join(dirname(fileURLToPath(import.meta.url)), "../../../service/src/runtime/reference-cases.json");
const { scope, loops, items, cases } = JSON.parse(readFileSync(CASES, "utf8")) as {
  scope: Record<string, unknown>;
  loops: string[];
  items: string[];
  cases: Case[];
};
const contentsOf = (text: string) => [...text.matchAll(REFERENCE)].map(([, content]) => content!);
const rows = (list: Case[]) => list.map((row) => [row.says, row.text, row] as const);
// The service fills a step's account in later, and leaves what it can't fill as it is written.
const isLeft = ({ text }: Case) => text.startsWith("{{$account");

describe("the service's list of references", () => {
  it.each(rows(cases))("names the same steps: %s: %s", (_, text, { names }) => {
    const run = { loops: new Set(loops), filledIn: new Set(items.flatMap((item) => [item, `${item}Index`])) };
    const named = contentsOf(text).flatMap((content) => pathsIn(content).flatMap((path) => stepsOnPath(path, run)));
    expect(named.map(({ name }) => name)).toEqual(names);
  });

  // Whether a failed step's own path makes a run refuse it is not in its output.
  it.each(rows(cases.filter((row) => !row.refused && !isLeft(row))))("gives the same value: %s: %s", (_, text, { value, missing }) => {
    const [content, ...more] = contentsOf(text);
    const read = (inside: string) => lookUp(inside, scope).value;
    const given = `{{${content}}}` === text && more.length === 0 ? read(content!) : text.replace(REFERENCE, (_whole, inside: string) => String(read(inside)));
    expect(given).toEqual(missing ? undefined : value === undefined ? text : value);
  });

  it.each(rows(cases.filter(({ refused }) => refused?.includes("unknown step"))))("looks for the same unknown step: %s: %s", (_, text, { refused }) => {
    expect(lookUp(contentsOf(text)[0]!, scope).names).toEqual([/unknown step "(.*)"$/.exec(refused!)![1]]);
  });

  it("has all three kinds, so none of these runs on nothing", () => {
    expect(cases.length).toBeGreaterThan(60);
    expect(cases.some((row) => row.missing)).toBe(true);
    expect(cases.filter(({ refused }) => refused?.includes("unknown step")).length).toBeGreaterThan(1);
  });
});

describe("what a run looks under", () => {
  it.each([
    ["nothing behind the first that has a value", "a.x ?? b.x ?? c.x", ["a"], 1],
    ["the next where one has none, or isn't known yet", "a.gone ?? z.x ?? b.x ?? c.x", ["a", "z", "b"], 2],
    ["a variable, last", "a.gone ?? $vars.region", ["a", "$vars"], undefined],
    ["one path where a variable stands first", "$vars.region ?? a.x", ["$vars"], undefined],
    ["one path where the variable has no such name", "a.x ?? $vars.Region", ["a"], undefined],
    ["the error of a failed step", "f.error.message ?? b.x", ["f"], "boom"],
    ["no name every object has", "constructor.name ?? b.x", ["constructor", "b"], 2],
  ])("%s", (_, content, names, value) => {
    const outputs = { a: { x: 1 }, b: { x: 2 }, c: { x: 3 }, f: { error: { message: "boom" }, __errored: true } };
    expect(lookUp(content, outputs)).toEqual({ names, value });
  });
});

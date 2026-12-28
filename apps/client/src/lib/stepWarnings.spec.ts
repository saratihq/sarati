import { describe, expect, it } from "vitest";
import type { SaveWarning } from "@/api/client";
import { atNoStep, inShort, warnedIn } from "@/lib/stepWarnings";

const about = (code: string, node_id?: string): SaveWarning => ({ code, message: `${code} at ${node_id}`, node_id });
const doc = { nodes: [{ id: "a", name: "First" }, { id: "b", name: "" }] };
const more: SaveWarning = { code: "and_more", message: "And 1,200 more." };

describe("a step's warnings in short", () => {
  it.each([
    [["reads_failed_step"], "Value may be missing"],
    [["broken_reference", "broken_reference"], "Broken reference"],
    [["waits_when_nothing_fails", "broken_reference"], "Waits longer +1"],
    [["wire_not_followed", "error_wire_not_followed"], "Wire not followed"],
    [["reads_too_soon", "reply_too_soon", "reads_failed_step"], "Value may be missing"],
    [["nothing_leads_here"], "Nothing leads here"],
    [["two_replies"], "Two replies"],
    [["reply_unheard"], "Nobody hears it"],
    [["reply_in_loop"], "First round replies"],
    [["way_without_reply"], "A way has no reply"],
    [["reply_then_waits"], "Caller waits longer"],
    [["one_the_editor_does_not_know"], "Has a warning"],
  ])("of %j are %s", (codes, short) => {
    expect(inShort(codes.map((code) => about(code, "a")))).toBe(short);
  });
});

describe("what of the warnings a document's steps show", () => {
  it("lists its steps in its own order and counts what a long list leaves out", () => {
    expect(warnedIn(doc, [about("x", "b"), about("y", "a"), about("z", "a"), more])).toEqual({
      steps: [{ id: "a", name: "First" }, { id: "b", name: "b" }],
      count: 1203,
      said: ["x at b", "y at a", "z at a"],
    });
  });

  it.each([
    ["a step deleted since", [about("x", "gone"), more]],
    ["no step", [about("x")]],
  ])("shows nothing about %s", (_, warnings) => {
    expect(warnedIn(doc, warnings)).toEqual({ steps: [], count: 0, said: [] });
  });

  it("leaves to the save what has no step, as a variable an environment lacks", () => {
    const [nowhere, gone] = [about("variables_not_set"), about("dangling_edge", "gone")];
    expect(atNoStep(doc, [about("x", "a"), nowhere, more, gone])).toEqual([nowhere, gone]);
    expect(atNoStep(doc, undefined)).toEqual([]);
  });
});

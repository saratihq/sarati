import { describe, expect, it } from "vitest";
import { isUntitled, numbered } from "@/lib/workflowNames";

describe("numbered", () => {
  it.each([
    [[], "Leads"],
    [["Orders", "Leads 2"], "Leads"],
    [["Leads"], "Leads 2"],
    [["Leads 2", "Leads", "Leads 4"], "Leads 3"],
  ])("beside %j", (taken, name) => {
    expect(numbered("Leads", taken)).toBe(name);
  });
});

it.each([
  ["", true],
  ["Untitled workflow", true],
  ["Untitled workflow 12", true],
  ["Untitled workflow of mine", false],
  ["Leads 2", false],
])("%j is untitled: %s", (name, untitled) => {
  expect(isUntitled(name)).toBe(untitled);
});

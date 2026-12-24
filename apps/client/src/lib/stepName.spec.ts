import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_STEP_NAME, nameForNewStep, stepNameProblem } from "@/lib/stepName";

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "../../../service/src/compose/author-validation.ts");

describe("the most characters a step's name may have", () => {
  it("is the number the service refuses a save by", () => {
    const [, number] = /export const MAX_STEP_NAME = ([\d_]+);/.exec(readFileSync(SERVICE, "utf8"))!;
    expect(MAX_STEP_NAME).toBe(Number(number.replaceAll("_", "")));
  });

  it("is said only of a name over it", () => {
    expect(stepNameProblem("x".repeat(MAX_STEP_NAME))).toBeNull();
    expect(stepNameProblem("x".repeat(1_201))).toBe("A step's name can have at most 200 characters. This one has 1,201.");
    expect(stepNameProblem(undefined)).toBeNull();
  });

  it.each([
    ["a name within it as it is", "Send mail", "Send mail"],
    ["the start of a longer one", "ab".repeat(150), "ab".repeat(100)],
    ["no half of a character at the cut", `${"x".repeat(199)}🎉🎉`, "x".repeat(199)],
    ["a whole one just before it", `${"x".repeat(198)}🎉🎉`, `${"x".repeat(198)}🎉`],
  ])("leaves a step the editor makes %s", (_, name, kept) => {
    expect(nameForNewStep(name)).toBe(kept);
  });
});

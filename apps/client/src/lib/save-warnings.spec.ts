import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { firstAndMore } from "@/lib/save-warnings";

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "../../../service/src/compose/author-validation.ts");

/** How the service ends a list it cut, for `count` entries left out. */
function leftOut(count: number): string {
  const [, before, after] = /more\(`([^`$]*)\$\{counted\([^`]*\)\}([^`$]*)`\)/.exec(readFileSync(SERVICE, "utf8"))!;
  return `${before}${count.toLocaleString("en-US")}${after}`;
}

describe("firstAndMore", () => {
  it.each([
    [1, "a (+2 more)"],
    [24_900, "a (+24,901 more)"],
  ])("counts the %i problems the service's own last entry stands for", (count, said) => {
    expect(firstAndMore(["a", "b", leftOut(count)])).toBe(said);
  });

  it("counts any other entry once, and says no number for a single one", () => {
    expect(firstAndMore(["a", "And 5 more steps read it."])).toBe("a (+1 more)");
    expect(firstAndMore(["a"])).toBe("a");
  });
});

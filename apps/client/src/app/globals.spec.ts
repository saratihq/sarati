import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "globals.css"), "utf8");

function stoppedUnderReducedMotion(): string[] {
  const blocks = css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([^{}]*)\{\s*animation: none;\s*\}/g);
  return [...blocks].flatMap((block) => block[1].split(",").map((selector) => selector.trim()));
}

describe("globals.css: reduced motion", () => {
  it("stops the loading skeletons' pulse for anyone who asks for less motion", () => {
    expect(stoppedUnderReducedMotion()).toContain(".animate-pulse");
  });
});

describe("globals.css: the sticky page header", () => {
  it("keeps what focus or a #link scrolls to clear of it, a focus ring included, at the height it is drawn", () => {
    expect(css).toMatch(/:root \{[^}]*--orchestr-page-header-height: [^;]+;/);
    expect(css).toMatch(
      /html:has\(\[data-page-header\]\) \{\s*scroll-padding-top: calc\(var\(--orchestr-page-header-height\) \+ 4px\);\s*\}/,
    );
  });
});

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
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

type Rgba = [number, number, number, number];

function tokensOf(theme: ":root" | ".dark"): Record<string, string> {
  const block = new RegExp(`\\n${theme.replace(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
}

function rgbaOf(value: string | undefined): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value ?? "");
  if (hex) return [0, 2, 4].map((at) => parseInt(hex[1].slice(at, at + 2), 16)).concat(1) as Rgba;
  const fn = /^rgba?\(([^)]+)\)$/.exec(value ?? "");
  if (!fn) throw new Error(`not a colour: ${value}`);
  const [r, g, b, a = 1] = fn[1].split(",").map(Number);
  return [r, g, b, a];
}

const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as Rgba;

const luminance = ([r, g, b]: Rgba) =>
  [r, g, b]
    .map((c) => c / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);

function contrast(a: Rgba, b: Rgba): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

const SURFACES = ["surface", "surface-card", "surface-raised", "surface-node"];
const FILLS = ["accent-tint", "accent-tint-strong", "danger-tint", "success-tint", "warning-tint", "ai-tint", "info-tint", "violet-tint", "field", "field-strong"];

describe.each([":root", ".dark"] as const)("globals.css %s: the focus mark", (theme) => {
  const tokens = tokensOf(theme);
  const colour = (name: string) => rgbaOf(tokens[`--orchestr-${name}`]);
  const grounds = SURFACES.flatMap((surface) => [
    [surface, colour(surface)] as const,
    ...FILLS.map((fill) => [`${fill} on ${surface}`, over(colour(fill), colour(surface))] as const),
  ]);

  it.each(grounds)("stands out 3:1 or more against %s, as WCAG 1.4.11 asks of a focus indicator", (_ground, ground) => {
    expect(contrast(over(colour("focus"), ground), ground)).toBeGreaterThanOrEqual(3);
  });
});

const ringedBy = () =>
  (/\n(:focus-visible(?:,\s*[^{},]+)*)\s*\{\s*outline: 2px solid var\(--orchestr-focus\);\s*outline-offset: 2px;\s*\}/.exec(css)?.[1] ?? "")
    .split(",")
    .map((selector) => selector.trim());

describe("globals.css: what draws focus", () => {
  it("rings what has keyboard focus in the focus colour, clear of its edge", () => {
    expect(ringedBy()[0]).toBe(":focus-visible");
  });

  it("rings the canvas's steps and wires too, out-ranking each React Flow rule that takes the ring off", () => {
    const flow = readFileSync(createRequire(import.meta.url).resolve("@xyflow/react/dist/style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const takenOff = [...flow.matchAll(/([^{}]+)\{[^{}]*outline: none;[^{}]*\}/g)]
      .flatMap(([, selectors]) => selectors.split(",").map((selector) => selector.trim()))
      .filter((selector) => selector.endsWith(":focus-visible"));

    expect(takenOff).not.toEqual([]);
    for (const selector of takenOff) expect(ringedBy()).toContain(`.react-flow ${selector}`);
  });

  it("draws a menu item's ring inside it, where its neighbours and the menu's edge leave no room outside", () => {
    expect(css).toMatch(/\n\[data-menu-item\]:focus-visible \{\s*outline-offset: -2px;\s*\}/);
  });
});

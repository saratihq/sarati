import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { contrast, css, over, rgbaOf, ringRoom, tokensOf } from "./tokens.testing";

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

describe("globals.css: fields on a phone", () => {
  it("writes them at 16px, below which Safari on an iPhone zooms in on one, outside every layer so no smaller size of a field's own wins, and lets them shrink beside a button", () => {
    const [, fields] = /\n@media \(pointer: coarse\) and \(max-width: 639px\) \{\s*([^{}]+?)\s*\{\s*min-width: 0;\s*font-size: 16px;\s*\}\s*\}/.exec(css) ?? [];
    expect(fields?.split(/,\s*/)).toEqual(["input", "textarea", "select", ".cm-editor .cm-scroller"]);
  });

  it("has no field that forces a size of its own at every width, which would win over it", () => {
    const src = `${process.cwd()}/src/`;
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !file.includes(".spec."));
    expect(files.filter((file) => /(?<![\w:-])!text-(xs|sm|\[\d)/.test(readFileSync(src + file, "utf8")))).toEqual([]);
  });
});

describe("globals.css: a canvas on a page that scrolls", () => {
  it("lets one finger on it scroll the page, out-ranking React Flow's own rule, and keeps the browser's pinch off it", () => {
    expect(css).toMatch(/\n\.two-finger-canvas \.react-flow__pane \{\s*touch-action: pan-x pan-y;\s*\}/);
  });
});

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

// Each hue as words on its own tint; the blue's words there take its bright step.
const WORDS_ON_TINT = [["success", "success-tint"], ["warning", "warning-tint"], ["danger", "danger-tint"], ["ai-bright", "ai-tint"], ["info", "info-tint"], ["violet", "violet-tint"]];

describe.each([":root", ".dark"] as const)("globals.css %s: a hue's words on its own tint", (theme) => {
  const tokens = tokensOf(theme);
  const colour = (name: string) => rgbaOf(tokens[`--orchestr-${name}`]);
  const seats = WORDS_ON_TINT.flatMap(([words, tint]) => SURFACES.map((surface) => [words, tint, surface] as const));

  it.each(seats)("%s reads 4.5:1 or more on %s over %s, as WCAG 1.4.3 asks", (words, tint, surface) => {
    const ground = over(colour(tint), colour(surface));
    expect(contrast(colour(words), ground)).toBeGreaterThanOrEqual(4.5);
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

describe("globals.css: room for the ring", () => {
  it("scrolls whatever focus can land on into view with its whole ring, so a scroller's edge never cuts one side off, below any scroll margin of its own", () => {
    const [, width, offset] = /\n:focus-visible,[^{]*\{\s*outline: (\d+)px solid var\(--orchestr-focus\);\s*outline-offset: (\d+)px;/.exec(css) ?? [];
    document.body.innerHTML = '<a href="#x">a</a><button>b</button><input /><select></select><textarea></textarea><div tabindex="0">c</div><div tabindex="-1">d</div>';

    expect(ringRoom.margin).toBeGreaterThanOrEqual(Number(width) + Number(offset));
    for (const element of document.body.children) expect(element.matches(ringRoom.selector)).toBe(true);
  });
});

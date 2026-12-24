import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { contrast, css, over, rgbaOf, ringRoom, tokensOf, type Rgba } from "./tokens.testing";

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

const fieldsOnAPhone = () => {
  const [, conditions, fields] = /\n@media ([^{}]+) \{\s*([^{}]+?)\s*\{\s*min-width: 0;\s*font-size: 16px;\s*\}\s*\}/.exec(css) ?? [];
  return { conditions: conditions?.split(/,\s*/) ?? [], fields: fields?.split(/,\s*/) };
};

describe("globals.css: fields on a phone", () => {
  it("writes them at 16px, below which Safari on an iPhone zooms in on one, outside every layer so no smaller size of a field's own wins, and lets them shrink beside a button", () => {
    expect(fieldsOnAPhone().fields).toEqual(["input", "textarea", "select", ".cm-editor .cm-scroller"]);
  });

  it.each([
    ["a phone", 390, 664, true],
    ["a phone on its side", 844, 390, true],
    ["a small phone on its side", 667, 331, true],
    ["a tablet in a narrow split view", 507, 1000, true],
    ["a tablet in a wide split view", 678, 940, false],
    ["a tablet on its side", 1024, 690, false],
    ["a small touch laptop", 1280, 580, false],
  ])("does so on %s: %i by %i, %s", (_device, width, height, expected) => {
    const applies = fieldsOnAPhone().conditions.some((condition) => {
      const [, side, most] = /^\(pointer: coarse\) and \(max-(width|height): (\d+)px\)$/.exec(condition)!;
      return (side === "width" ? width : height) <= Number(most);
    });
    expect(applies).toBe(expected);
  });

  it("has no field that forces a size of its own, which would win over it", () => {
    const src = `${process.cwd()}/src/`;
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !file.includes(".spec."));
    expect(files.filter((file) => /!text-(xs|sm|\[\d)/.test(readFileSync(src + file, "utf8")))).toEqual([]);
  });
});

describe("globals.css: a canvas on a page that scrolls", () => {
  it("lets one finger on it scroll the page, out-ranking React Flow's own rule, and keeps the browser's pinch off it", () => {
    expect(css).toMatch(/\n\.two-finger-canvas \.react-flow__pane \{\s*touch-action: pan-x pan-y;\s*\}/);
  });

  it("lets a finger or a drag that starts on a connection through to the canvas, which React Flow moves from anywhere but there", () => {
    expect(css).toMatch(/\n\.two-finger-canvas \.react-flow__edge \{\s*pointer-events: none;\s*\}/);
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

const sources = () => {
  const src = `${process.cwd()}/src/`;
  return readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx") && !file.includes(".spec."))
    .map((file) => [file, readFileSync(src + file, "utf8")] as const);
};

const INKS = ["ink-strong", "ink", "accent", "ink-muted", "ink-subtle"];
const HUES = ["success", "warning", "danger", "ai-bright"];
// Words on a fill of its own colour, and the blue, which stands on no canvas step.
const SEATED = [["surface", "accent"], ["surface", "ink"], ["surface", "diff-before"], ["surface", "diff-after"], ["surface-card", "danger"], ["on-warning", "warning"], ["ai", "surface"], ["ai", "surface-card"], ["ai", "surface-raised"]];

/** What `.canvas-inset` lays over the page. */
const CANVAS: Record<":root" | ".dark", Rgba> = { ":root": [9, 9, 11, 0.04], ".dark": [0, 0, 0, 0.3] };

describe.each([":root", ".dark"] as const)("globals.css %s: words", (theme) => {
  const tokens = tokensOf(theme);
  const colour = (name: string) => rgbaOf(tokens[`--orchestr-${name}`]);
  const tintOf = (name: string, alpha: number) => [...colour(name).slice(0, 3), alpha] as Rgba;
  const onSurfaces = (words: string[], fills: string[], surfaces = SURFACES) =>
    words.flatMap((word) =>
      surfaces.flatMap((surface) => [
        [word, surface, colour(surface)] as const,
        ...fills.map((fill) => [word, `${fill} on ${surface}`, over(colour(fill), colour(surface))] as const),
      ]),
    );
  const seats = [
    // The strong tint is a chosen or pointed-at row's: its words are never the quiet grey.
    ...onSurfaces(INKS, FILLS.filter((fill) => fill !== "accent-tint-strong")),
    ...onSurfaces(["ink", "ink-muted"], ["accent-tint-strong"]),
    ...onSurfaces([...HUES, "diff-after"], []),
    // A canvas step has no tinted row.
    ...onSurfaces(HUES, ["accent-tint", "field"], SURFACES.filter((surface) => surface !== "surface-node")),
    ...SEATED.map(([word, fill]) => [word, fill, colour(fill)] as const),
    // A label's tint on a chosen row's.
    ...SURFACES.map((surface) => ["ink-muted", `accent-tint twice on ${surface}`, over(colour("accent-tint"), over(colour("accent-tint"), colour(surface)))] as const),
    // A step in Compare, tinted by what happened to it, on the canvas.
    ...[colour("success-tint"), colour("danger-tint"), tintOf("diff-before", 0.08), tintOf("diff-after", 0.1)].map(
      (tint, i) => ["ink-subtle", `a step that is ${["added", "removed", "as before", "changed"][i]}`, over(tint, over(CANVAS[theme], colour("surface")))] as const,
    ),
    // Compare's counts, each on a tint of its own colour.
    ...["success", "danger", "diff-after"].flatMap((word) =>
      SURFACES.map((surface) => [word, `9% of itself on ${surface}`, over(tintOf(word, 0.09), colour(surface))] as const),
    ),
  ];

  it.each(seats)("%s reads 4.5:1 or more on %s, as WCAG 1.4.3 asks", (word, _seat, ground) => {
    expect(contrast(over(colour(word), ground), ground)).toBeGreaterThanOrEqual(4.5);
  });

  it("are in no colour that isn't measured here", () => {
    const used = sources()
      .flatMap(([, text]) => [...text.matchAll(/(?<![\w-])(?:color: [^;,}]*|text-\[var\([^)]*\))/g)])
      .flatMap(([words]) => [...words.matchAll(/--orchestr-([a-z-]+)/g)].map(([, name]) => name));
    const measured = new Set([...seats.map(([word]) => word as string), "ink-faint"]);
    expect(used).toContain("ink-subtle");
    expect([...new Set(used)].filter((name) => !measured.has(name))).toEqual([]);
  });
});

describe("globals.css: the faint grey and see-through words", () => {
  it("draws nothing but the marks between words in the faint grey", () => {
    const drawn = sources().flatMap(([file, text]) => [...text.matchAll(/(?<![\w-])color: [^;}]*ink-faint[^>]*>\s*([^<]*)/g)].map(([, words]) => `${file}: ${words.trim()}`));
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn.filter((mark) => !/: [·/]$/.test(mark))).toEqual([]);
  });

  it("makes no words quieter by making them see-through", () => {
    const seeThrough = sources().flatMap(([file, text]) => [...text.matchAll(/"[^"\n]*(?<![\w-])text-\[[\d.]+px\][^"\n]*"/g)].filter(([classes]) => /(?<![\w:-])opacity-[1-9]\d(?!\d)/.test(classes)).map(([classes]) => `${file}: ${classes}`));
    expect(seeThrough).toEqual([]);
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

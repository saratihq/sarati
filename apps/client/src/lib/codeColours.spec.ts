import { defaultHighlightStyle } from "@codemirror/language";
import { oneDarkHighlightStyle } from "@uiw/react-codemirror";
import { describe, expect, it } from "vitest";
import { contrast, over, rgbaOf, type Rgba } from "@/app/tokens.testing";
import { codeStyles } from "@/lib/codeColours";

const rgba = (hex: string) => rgbaOf(hex.replace(/^#(.)(.)(.)$/, "#$1$1$2$2$3$3"));

/** The library's page in each theme, and what it lays over the line the cursor is in. */
const GROUND: Record<"light" | "dark", [Rgba, Rgba]> = {
  light: [rgba("#fff"), [0xcc, 0xee, 0xff, 0x44 / 255]],
  dark: [rgba("#282c34"), [0x66, 0x99, 0xff, 0x0b / 255]],
};

describe.each(["light", "dark"] as const)("the code editor's colours, %s", (theme) => {
  const library = { light: defaultHighlightStyle, dark: oneDarkHighlightStyle }[theme];
  const colours = [...new Set(codeStyles[theme].specs.flatMap((spec) => (typeof spec.color === "string" ? [spec.color] : [])))];

  it.each(colours)("%s reads 4.5:1 or more, on the cursor's line too", (colour) => {
    const [page, line] = GROUND[theme];
    expect(contrast(rgba(colour), page)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(rgba(colour), over(line, page))).toBeGreaterThanOrEqual(4.5);
  });

  it("are the library's own, the faint ones aside", () => {
    const changed = library.specs.filter((spec, i) => spec.color !== codeStyles[theme].specs[i].color).map((spec) => spec.color);
    expect(codeStyles[theme].specs.map((spec) => spec.tag)).toEqual(library.specs.map((spec) => spec.tag));
    expect([...new Set(changed)].sort()).toEqual({ light: ["#085", "#e40", "#f00"], dark: ["#7d8799", "#c678dd", "#e06c75"] }[theme]);
  });
});

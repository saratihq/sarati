import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** globals.css as written: the client's token source. */
export const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "globals.css"), "utf8");

const ROOM = /\n@layer base \{\s*:where\(([^)]+)\) \{\s*scroll-margin: (\d+)px;\s*\}\s*\}/.exec(css);

/** What globals.css keeps clear around when focus scrolls it into view, and by how many pixels. */
export const ringRoom = { selector: ROOM?.[1] ?? "", margin: Number(ROOM?.[2]) };

/** Red, green and blue from 0 to 255, then alpha from 0 to 1. */
export type Rgba = [number, number, number, number];

/** The custom properties one theme block of globals.css declares, by name. */
export function tokensOf(theme: ":root" | ".dark"): Record<string, string> {
  const block = new RegExp(`\\n${theme.replace(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
}

/** A `#rrggbb`, `rgb()` or `rgba()` colour. */
export function rgbaOf(value: string | undefined): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value ?? "");
  if (hex) return [0, 2, 4].map((at) => parseInt(hex[1].slice(at, at + 2), 16)).concat(1) as Rgba;
  const fn = /^rgba?\(([^)]+)\)$/.exec(value ?? "");
  if (!fn) throw new Error(`not a colour: ${value}`);
  const [r, g, b, a = 1] = fn[1].split(",").map(Number);
  return [r, g, b, a];
}

/** `top` painted over `under`, either of them see-through. */
export function over(top: Rgba, under: Rgba): Rgba {
  const alpha = top[3] + under[3] * (1 - top[3]);
  if (alpha === 0) return [0, 0, 0, 0];
  return [0, 1, 2].map((i) => (top[i] * top[3] + under[i] * under[3] * (1 - top[3])) / alpha).concat(alpha) as Rgba;
}

const luminance = ([r, g, b]: Rgba) =>
  [r, g, b]
    .map((c) => c / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);

/** WCAG contrast ratio of two opaque colours. */
export function contrast(a: Rgba, b: Rgba): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

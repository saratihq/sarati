import { keysOfPath } from "@/lib/keysOfPath";
import { stepTypeLabel } from "@/lib/stepType";

/** What a value is the whole of: a step, one of its fields, or a part inside a field's value. */
export type ValueKind = "step" | "field" | "part";

export function kindAt(path: string | null | undefined): ValueKind {
  if (!path) return "step";
  return (keysOfPath(path)?.length ?? 0) > 2 ? "part" : "field";
}

/** Whether a side holds a value: a field may be missing or null when it has none, inside a value null is one. */
export function hasValue(value: unknown, kind: ValueKind): boolean {
  return kind === "part" ? value !== undefined : value != null;
}

/** One side of a change as it reads on screen, and the part of it that differs from the other side. */
export interface ShownValue {
  text: string;
  /** The differing part, as offsets in `text`; empty when this side only lacks something. */
  from: number;
  to: number;
  /** The differing parts would look alike, so every character of them outside ASCII is named. */
  spellOut: boolean;
  /** A list or an object, whose line breaks are layout; one inside its text reads `\n`. */
  isStructure: boolean;
}

/** A run of plain text, or a character that would not show, by the mark that stands for it. */
export type TextPart = string | { mark: string; name: string };

/** How much of a long value shows before "show full". */
const VISIBLE_LENGTH = 80;
const LEAD_LENGTH = 20;

const NAMED_MARKS: Record<string, { mark: string; name: string }> = {
  "\n": { mark: "↵", name: "line break" },
  "\t": { mark: "⇥", name: "tab" },
  "\r": { mark: "␍", name: "carriage return" },
  " ": { mark: "␣", name: "space" },
  "\u00a0": { mark: "U+00A0", name: "no-break space" },
  "\u200b": { mark: "U+200B", name: "zero-width space" },
  "\ufeff": { mark: "U+FEFF", name: "byte order mark" },
};

const JOINERS = /[\u200c\u200d\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
// Joiners shape emoji and many scripts, so one counts as invisible only where it has nothing to join.
const INVISIBLE =
  /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115f\u1160\u2800\u3164\uffa0]|(?! )\p{Zs}|(?<!(?!\p{Script=Latin})[\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])[\u200c\u200d\ufe0e\ufe0f]/gu;
const BREAKS = /[\n\r\t]/gu;
const NOT_PLAIN_ASCII = /[^\x20-\x7e]/gu;
const ONLY_SPACES = /^ +$/;
const JOINED_TO_PREVIOUS = /^[\p{M}\p{Emoji_Modifier}\p{Regional_Indicator}\u200c\u200d\ufe0e\ufe0f]/u;

/** How a field with no value reads. */
const NOT_SET = "not set";
const OTHER_TYPES = new Set(["true", "false", "null", NOT_SET]);
const readsAsAnotherType = (text: string): boolean => !Number.isNaN(Number(text)) || OTHER_TYPES.has(text);

// Laid out, a step's own fields and those of its parameters are the ones indented by two or four; text holds no line break.
const EMPTY_FIELD = /(?<=\n(?: {2}| {4})"(?:[^"\\]|\\.)*": )null(?=,?\n)/g;

/** A value as JSON laid out for a person, `not set` for a field that has none: for reading, never to be parsed. */
export function readableJson(value: unknown, kind: ValueKind = "field"): string {
  if (!hasValue(value, kind)) return NOT_SET;
  if (kind !== "step") return JSON.stringify(value, null, 2);
  return JSON.stringify(withTypeInWords(value), null, 2).replace(EMPTY_FIELD, NOT_SET);
}

function withTypeInWords(step: unknown): unknown {
  const type = (step as { node_type?: unknown }).node_type;
  return typeof type === "string" ? { ...(step as object), node_type: stepTypeLabel(type) } : step;
}

const isStructure = (value: unknown): boolean => typeof value === "object" && value !== null;

// Text goes in quotes where, bare, it would read as nothing, as another type, or as text in quotes.
function textOf(value: unknown, other: unknown, isLaidOut: boolean, kind: ValueKind): string {
  if (!hasValue(value, kind)) return NOT_SET;
  if (isStructure(value)) {
    const laidOut = readableJson(value, kind);
    return isLaidOut ? laidOut : laidOut.replace(/\n */g, " ");
  }
  if (typeof value !== "string") return String(value);
  const quoted =
    value.trim() !== value ||
    readsAsAnotherType(value) ||
    (value.startsWith('"') && value.endsWith('"')) ||
    (isStructure(other) && /^[[{]/.test(value));
  return quoted ? `"${value}"` : value;
}

/** Whether cutting `text` at `at` would split one visible character. */
function splitsCharacter(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const code = text.charCodeAt(at);
  const lowSurrogate = code >= 0xdc00 && code <= 0xdfff;
  return lowSurrogate || text[at - 1] === "\u200d" || JOINED_TO_PREVIOUS.test(text.slice(at, at + 2));
}

function sharedStart(a: string, b: string): number {
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) at++;
  while (splitsCharacter(a, at) || splitsCharacter(b, at)) at--;
  return at;
}

function sharedEnd(a: string, b: string, start: number): number {
  const longest = Math.min(a.length, b.length) - start;
  let shared = 0;
  while (shared < longest && a[a.length - 1 - shared] === b[b.length - 1 - shared]) shared++;
  while (shared > 0 && (splitsCharacter(a, a.length - shared) || splitsCharacter(b, b.length - shared))) shared--;
  return shared;
}

// Cyrillic and Greek letters, each before the Latin one it looks like.
const ALIKE = new Map(
  ("аa еe оo рp сc уy хx іi јj ѕs һh ԁd ԛq ԝw ӏl ӀI АA ВB ЕE КK МM НH ОO РP СC ТT УY ХX ІI ЈJ ЅS ԌG ԚQ ԜW " +
    "οo αa νv ρp ιi υu ΑA ΒB ΕE ΖZ ΗH ΙI ΚK ΜM ΝN ΟO ΡP ΤT ΥY ΧX")
    .split(" ")
    .map((pair) => [...pair] as [string, string]),
);
const asLatin = (text: string): string => text.replace(/\p{L}/gu, (letter) => ALIKE.get(letter) ?? letter);
const lookOf = (text: string): string => asLatin(text.replace(JOINERS, "").normalize("NFC"));

const LATIN = /\p{Script=Latin}/u;
/** The other scripts with letters that look Latin: any of a script's letters, and one that looks like no Latin letter. */
const FOREIGN = ["Cyrillic", "Greek"].map((script) => {
  const letter = `(?=\\p{L})\\p{Script=${script}}`;
  return { any: new RegExp(letter, "u"), own: new RegExp(`(?![${[...ALIKE.keys()].join("")}])${letter}`, "u") };
});
const IN_WORD = /^[\p{L}\p{M}]/u;

/** The texts in what a value reads as that reach into `start` to `end`: the strings of a list or an object, their escapes blanked, else all of it. */
function textsIn({ text, isStructure }: ShownValue, start: number, end: number): Array<{ text: string; at: number }> {
  if (!isStructure) return [{ text, at: 0 }];
  const unescaped = text.replace(/\\(?:u[\da-f]{4}|.)/gi, (escape) => " ".repeat(escape.length));
  const found = [];
  for (const { 0: one, index: at } of unescaped.matchAll(/"[^"]*"/g)) {
    if (at >= end) break;
    if (at + one.length > start) found.push({ text: one, at });
  }
  return found;
}

/** Where the word that reaches over `at` starts. */
function wordStart(text: string, at: number): number {
  let start = at;
  while (start > 0) {
    const before = start - (/[\udc00-\udfff]/.test(text[start - 1]) ? 2 : 1);
    if (!IN_WORD.test(text.slice(before, start))) break;
    start = before;
  }
  return start;
}

/** Where a value holds letters from `start` to `end` that only look Latin, in words that read as Latin ones: `а` in `pаypal` always, a word of nothing else only beside Latin, not in capitals (`ООО Acme`), and in a text that is not plainly written in its script. */
function alikeLetters(shown: ShownValue, start: number, end: number): Set<number> {
  const part = shown.text.slice(start, end);
  if (!FOREIGN.some(({ any }) => any.test(part))) return new Set();
  return new Set(
    textsIn(shown, start, end).flatMap(({ text, at }) => {
      if (!LATIN.test(text)) return [];
      const written = FOREIGN.filter(({ own }) => own.test(text));
      const words = /[\p{L}\p{M}]+/gu;
      words.lastIndex = wordStart(text, Math.max(start - at, 0));
      const found = [];
      for (let word = words.exec(text); word && at + word.index < end; word = words.exec(text)) found.push(word);
      return found
        .filter(([word]) => /^[\p{Script=Latin}\p{M}]+$/u.test(asLatin(word)))
        .filter(([word]) => LATIN.test(word) || (/\p{Ll}/u.test(word) && !written.some(({ any }) => any.test(word))))
        .flatMap(({ 0: word, index }) => [...word.matchAll(/(?!\p{Script=Latin})\p{L}/gu)].map((letter) => at + index + letter.index));
    }),
  );
}

/** Both sides of a change as they read on screen, a list or an object on one line unless `isLaidOut`: two values that differ never read the same. */
export function showChange(
  before: unknown,
  after: unknown,
  isLaidOut = false,
  kind: ValueKind = "field",
): { before: ShownValue; after: ShownValue } {
  const old = textOf(before, after, isLaidOut, kind);
  const now = textOf(after, before, isLaidOut, kind);
  const bothSet = before != null && after != null;
  const start = bothSet ? sharedStart(old, now) : 0;
  const end = bothSet ? sharedEnd(old, now, start) : 0;
  const spellOut = lookOf(old.slice(start, old.length - end)) === lookOf(now.slice(start, now.length - end));
  const side = (text: string, value: unknown): ShownValue => ({
    text,
    from: start,
    to: text.length - end,
    spellOut,
    isStructure: isStructure(value),
  });
  return { before: side(old, before), after: side(now, after) };
}

/** The part of a long value to show first: its start, or the surroundings of what changed when that lies further in. */
export function visibleRange({ text, from, to }: ShownValue): { start: number; end: number } {
  if (text.length <= VISIBLE_LENGTH) return { start: 0, end: text.length };
  const inTheStart = to <= VISIBLE_LENGTH || from <= LEAD_LENGTH;
  let start = inTheStart ? 0 : Math.min(from - LEAD_LENGTH, text.length - VISIBLE_LENGTH);
  let end = start + VISIBLE_LENGTH;
  while (splitsCharacter(text, start)) start--;
  while (splitsCharacter(text, end)) end++;
  return { start, end };
}

function markOf(character: string): { mark: string; name: string } {
  const code = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
  return NAMED_MARKS[character] ?? { mark: `U+${code}`, name: `character U+${code}` };
}

/** The text from `start` to `end` with a mark for every character that would not show; outside the change, line breaks and tabs only. */
export function markInvisible(shown: ShownValue, start: number, end: number, isChange: boolean): TextPart[] {
  const text = shown.text.slice(start, end);
  if (isChange && ONLY_SPACES.test(text)) return [...text].map(markOf);
  const alike = isChange && !shown.spellOut ? alikeLetters(shown, start, end) : new Set<number>();
  const letters = alike.size > 0 ? [...text.matchAll(/\p{L}/gu)].filter(({ index }) => alike.has(start + index)) : [];
  const marked = [...text.matchAll(isChange ? (shown.spellOut ? NOT_PLAIN_ASCII : INVISIBLE) : BREAKS), ...letters].sort(
    (a, b) => a.index - b.index,
  );
  const parts: TextPart[] = [];
  let at = 0;
  for (const match of marked) {
    if (shown.isStructure && match[0] === "\n") continue;
    if (match.index > at) parts.push(text.slice(at, match.index));
    parts.push(markOf(match[0]));
    at = match.index + match[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

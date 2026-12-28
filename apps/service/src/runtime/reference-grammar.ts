import { cut } from '../common/said';
import { ACCOUNT_REF_ROOT } from './account-ref';
import { TRIGGER_NAME, VARS_NAME, whileRound } from './run-names';
import { VARIABLE_NAME_SHAPE, VARS_ROOT } from './variable-rules';

/** A name between two dots of a path, and where it stands in what is between the braces. */
export interface PathPart {
  name: string;
  start: number;
  end: number;
}

/** One of the values a reference may stand for: what a path leads to or, as the last one, a fixed value. */
export type Alternative = { path: PathPart[]; text: string } | { fixed: string | number };

/** What a workflow's loops are called, and what they fill in for the steps inside them. */
export interface LoopNames {
  loops: ReadonlySet<string>;
  /** The name of each loop's item and of its place in the list. */
  items: ReadonlySet<string>;
}

/** What can be a step's id at all. */
export const ID_SHAPE = /^[\w-]+$/;

const FIXED_TEXT = /^"[^"]*"$/;
const FIXED_NUMBER = /^-?\d+(?:\.\d+)?$/;
/** Whether what stands after a `??` is a fixed value, or was meant to be one. */
export const isFixed = (text: string): boolean => /^\s*["']/.test(text) || FIXED_NUMBER.test(text.trim());

const SUM = /\s[-+*/%]\s/;
const PREVIOUS_ROUND = 'loopPrev' satisfies keyof ReturnType<typeof whileRound>;

/** What stands between the braces, cut at each `??` with a space on both sides; one inside a fixed text doesn't count. */
export function pieces(content: string): Array<{ text: string; start: number }> {
  const found: Array<{ text: string; start: number }> = [];
  for (let start = 0; ;) {
    const separator = /\s\?\?\s/g;
    const fixed = /\s*"[^"]*"/y;
    fixed.lastIndex = start;
    separator.lastIndex = start > 0 && fixed.test(content) ? fixed.lastIndex : start;
    const next = separator.exec(content);
    found.push({ text: content.slice(start, next ? next.index + 1 : undefined), start });
    if (!next) return found;
    start = next.index + 3;
  }
}

function pathOf({ text, start }: { text: string; start: number }): PathPart[] {
  const path: PathPart[] = [];
  let from = start;
  for (const raw of text.split('.')) {
    const name = raw.trim();
    const at = from + raw.indexOf(name);
    if (name !== '') path.push({ name, start: at, end: at + name.length });
    from += raw.length + 1;
  }
  return path;
}

const ONLY_THESE =
  'After ?? comes another reference or, as the last one, a number or a text in double quotes.';
const VARIABLE_LAST =
  'A run only starts when every variable it reads has a value, so what follows a variable is never used. Put the variable last.';
const NO_ACCOUNT =
  "An account's {{$account...}} is filled in later, so it can't stand beside ??. Use one or the other.";
const NO_VARIABLE = `After ${VARS_ROOT} comes a dot and the variable's own name.`;

/** What a `{{…}}` stands for: the first of its alternatives that has a value. */
export interface Reading {
  alternatives: Alternative[];
  /** Why a `??` in it can't be read. It is then the one path it was before `??` had a meaning, as a live version may hold it, and mostly leads to nothing. */
  unreadable?: string;
}

/** What a `{{…}}` holding `content` stands for, as a person wrote it. */
export const readingOf = (content: string): Reading => read(content, (piece) => piece);

/** {@link readingOf} one a plan holds, as the compiler wrote it. */
export const readingInPlan = (content: string): Reading => read(content, pieceAsWritten);

/** A variable as the compiler writes it into a plan. */
export const variableInPlan = (name: string): string => `${VARS_NAME}.${name}`;

/** The variables `value`, a part of a plan, may read; a text that only looks like one counts too. */
export const variablesInPlan = (value: unknown): Set<string> =>
  new Set(
    JSON.stringify(value)
      .split(variableInPlan(''))
      .slice(1)
      .map((rest) => /^\w*/.exec(rest)![0]),
  );

/** `content`, which names no variable, as the compiler writes it: a person's own `vars$.` gets a space, so that no run takes it for {@link variableInPlan}. One that begins with `$` is sent as text, so it stays. */
export const textInPlan = (content: string): string =>
  content.trimStart().startsWith('$')
    ? content
    : eachPiece(content, (piece) => respelled(piece, `${VARS_NAME}.`, `${VARS_NAME} .`));

/** What a `{{…}}` of a plan holds, as a person wrote it. */
export const asWritten = (content: string): string => eachPiece(content, pieceAsWritten);

const pieceAsWritten = (piece: string): string =>
  respelled(respelled(piece, `${VARS_NAME}.`, `${VARS_ROOT}.`), `${VARS_NAME} .`, `${VARS_NAME}.`);

function eachPiece(content: string, change: (piece: string) => string): string {
  if (!content.includes(VARS_NAME)) return content;
  return pieces(content)
    .map(({ text }) => change(text))
    .join('??');
}

function respelled(piece: string, from: string, to: string): string {
  const at = piece.length - piece.trimStart().length;
  return piece.startsWith(from, at) ? piece.slice(0, at) + to + piece.slice(at + from.length) : piece;
}

function read(content: string, written: (piece: string) => string): Reading {
  const parts = pieces(content);
  const whole = { path: pathOf({ text: content, start: 0 }), text: content.trim() };
  if (parts.length === 1) return { alternatives: [whole] };
  const unreadable = whyUnreadable(parts.map(({ text }) => written(text).trim()));
  if (unreadable) return { alternatives: [whole], unreadable };
  return {
    alternatives: parts.map((part, i) => {
      const text = part.text.trim();
      if (FIXED_TEXT.test(text)) return { fixed: text.slice(1, -1) };
      if (i > 0 && FIXED_NUMBER.test(text)) return { fixed: Number(text) };
      return { path: pathOf(part), text };
    }),
  };
}

// No pattern: one that begins with the spaces takes a time that grows with the square of their number.
const spacedOut = (text: string): string =>
  text
    .split('??')
    .map((part) => part.trim())
    .join(' ?? ');

/** `content` with a space on each side of every `??`, where one lacks it and what follows shows that it was meant to be one; null elsewhere, as it is then a part of a name. */
export function meantWithSpaces(content: string, isKnown: (root: string) => boolean): string | null {
  if (!content.includes('??')) return null;
  const parts = pieces(content);
  const spaced = parts
    .map(({ text }, i) => (i > 0 && isFixed(text) ? text : spacedOut(text)).trim())
    .join(' ?? ');
  if (pieces(spaced).length === parts.length) return null;
  const { alternatives, unreadable } = readingOf(spaced);
  const meant = alternatives.slice(1).every((one) => 'fixed' in one || isKnown(one.path[0]?.name ?? ''));
  return !unreadable && meant ? spaced : null;
}

function whyUnreadable(texts: readonly string[]): string | null {
  const last = texts.at(-1)!;
  if (texts.some((text) => text.startsWith(ACCOUNT_REF_ROOT))) return NO_ACCOUNT;
  if (texts.slice(0, -1).some((text) => text.startsWith(VARS_ROOT))) return VARIABLE_LAST;
  if (!/^[^"'$]/.test(texts[0]!) || !texts.slice(1, -1).every(namesStep)) return ONLY_THESE;
  if (last.startsWith(VARS_ROOT)) return variableNamed(last) === null ? NO_VARIABLE : null;
  return namesStep(last) || FIXED_TEXT.test(last) || FIXED_NUMBER.test(last) ? null : ONLY_THESE;
}

// Whether there is a step of that name is the run's to say: a loop's item may be called anything.
function namesStep(text: string): boolean {
  const root = pathOf({ text, start: 0 })[0]?.name;
  return (
    root !== undefined && root !== VARS_NAME && !root.startsWith('$') && !isFixed(text) && !SUM.test(text)
  );
}

/** What begins each sentence about how a `{{…}}` of `step` is written; never the whole of a long one. */
export const usesText = (step: string, content: string): string =>
  `"${step}" uses {{${cut(content.trim())}}}`;

/** What saving, and compiling where it is refused, says of a `{{…}}` of `step` that can't be read. */
export const unreadableText = (step: string, content: string, why: string): string =>
  `${usesText(step, content)}, which can't be read. ${why}`;

const NAMED_VARIABLE = /^\$vars\s*\.\s*(\S+)$/;

/** The variable that `text`, one alternative of a reference, names; null when it names none. */
export function variableNamed(text: string): string | null {
  const name = NAMED_VARIABLE.exec(text.trim())?.[1];
  return name !== undefined && VARIABLE_NAME_SHAPE.test(name) ? name : null;
}

/** The parts of `path` that name a step: its first, and through a loop's rounds one inside it. */
export function stepsOnPath(path: readonly PathPart[], { loops, items }: LoopNames): PathPart[] {
  const named: PathPart[] = [];
  const filledIn = (name: string): boolean =>
    name === TRIGGER_NAME || items.has(name) || Object.hasOwn(whileRound(), name);
  let at = path[0]?.name === PREVIOUS_ROUND ? 1 : 0;
  for (let part = path[at]; part && ID_SHAPE.test(part.name); part = path[at]) {
    if (at === 0 && filledIn(part.name)) break;
    named.push(part);
    // After a loop comes the number of a round, then a step inside it.
    if (!loops.has(part.name)) break;
    at += 2;
  }
  return named;
}

/** The steps a `{{…}}` holding `content` names, in order, one that can't be read included. */
export function stepsNamedIn(content: string, names: LoopNames): PathPart[] {
  return pieces(content).flatMap((piece, i) =>
    i > 0 && isFixed(piece.text) ? [] : stepsOnPath(pathOf(piece), names),
  );
}

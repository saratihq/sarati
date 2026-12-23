/** Every `{{…}}` in a text, as the run reads it. */
export const REFERENCE = /\{\{([^}]+)\}\}/g;

/** A name between two dots of a path, and where it stands in what is between the braces. */
export interface PathPart {
  name: string;
  start: number;
  end: number;
}

type Alternative = { path: PathPart[] } | { fixed: string | number };

const FIXED_TEXT = /^"[^"]*"$/;
const FIXED_NUMBER = /^-?\d+(?:\.\d+)?$/;
const VARIABLE = /^\$vars\s*\.\s*[a-z][a-z0-9_]{0,49}$/;
const SUM = /\s[-+*/%]\s/;
const STEP_ID = /^[\w-]+$/;

const isFixed = (text: string) => /^\s*["']/.test(text) || FIXED_NUMBER.test(text.trim());

/** What stands between the braces, cut at each `??` with a space on both sides; one inside a fixed text doesn't count. */
function pieces(content: string): { text: string; start: number }[] {
  const found: { text: string; start: number }[] = [];
  for (let start = 0; ; ) {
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
  for (const raw of text.split(".")) {
    const name = raw.trim();
    const at = from + raw.indexOf(name);
    if (name !== "") path.push({ name, start: at, end: at + name.length });
    from += raw.length + 1;
  }
  return path;
}

function namesStep(text: string): boolean {
  const root = pathOf({ text, start: 0 })[0]?.name;
  return root !== undefined && root !== "vars$" && !root.startsWith("$") && !isFixed(text) && !SUM.test(text);
}

function canBeRead(texts: string[]): boolean {
  const last = texts.at(-1)!;
  return (
    /^[^"'$]/.test(texts[0]!) &&
    texts.slice(1, -1).every(namesStep) &&
    (namesStep(last) || FIXED_TEXT.test(last) || FIXED_NUMBER.test(last) || VARIABLE.test(last))
  );
}

/** What a `{{…}}` holding `content` stands for: the first of these that has a value. With a `??` that can't be read it is one path, as it was before `??` had a meaning. */
function alternativesOf(content: string): Alternative[] {
  const parts = pieces(content);
  if (parts.length === 1 || !canBeRead(parts.map(({ text }) => text.trim()))) return [{ path: pathOf({ text: content, start: 0 }) }];
  return parts.map((part, i) => {
    const text = part.text.trim();
    if (i > 0 && FIXED_TEXT.test(text)) return { fixed: text.slice(1, -1) };
    if (i > 0 && FIXED_NUMBER.test(text)) return { fixed: Number(text) };
    return { path: pathOf(part) };
  });
}

/** Each path in a `{{…}}` holding `content`, one behind a `??` that can't be read included. */
export function pathsIn(content: string): PathPart[][] {
  return pieces(content).flatMap((piece, i) => (i > 0 && isFixed(piece.text) ? [] : [pathOf(piece)]));
}

/** The parts of `path` that name a step: its first, and through the rounds of one of `loops` one inside it. `filledIn` are the names of the loops' items and of their places. */
export function stepsOnPath(path: PathPart[], { loops, filledIn }: { loops: ReadonlySet<string>; filledIn: ReadonlySet<string> }): PathPart[] {
  const named: PathPart[] = [];
  const isOfTheRun = (name: string) => ["trigger", "loopRound", "loopPrev"].includes(name) || filledIn.has(name);
  let at = path[0]?.name === "loopPrev" ? 1 : 0;
  for (let part = path[at]; part && STEP_ID.test(part.name); part = path[at]) {
    if (at === 0 && isOfTheRun(part.name)) break;
    named.push(part);
    if (!loops.has(part.name)) break;
    // After a loop comes the number of a round, then a step inside it.
    at += 2;
  }
  return named;
}

/** What a run that knows `outputs` reads in a `{{…}}` holding `content`: the names it looks under, in order, and the value it ends with. */
export function lookUp(content: string, outputs: Record<string, unknown>): { names: string[]; value: unknown } {
  const names: string[] = [];
  const alternatives = alternativesOf(content);
  const isAlone = alternatives.length === 1;
  for (const alternative of alternatives) {
    if ("fixed" in alternative) return { names, value: alternative.fixed };
    const [root = "", ...rest] = alternative.path.map(({ name }) => name);
    names.push(root);
    let value: unknown = Object.hasOwn(outputs, root) ? outputs[root] : undefined;
    // Beside a `??`, a failed step has no value but its error.
    if (!isAlone && rest[0] !== "error" && (value as { __errored?: unknown } | null | undefined)?.__errored === true) continue;
    for (const key of rest) value = (value as Record<string, unknown> | null | undefined)?.[key];
    if (isAlone || (value !== undefined && value !== null)) return { names, value };
  }
  return { names, value: undefined };
}

import type { Variable, VariableType, VariableValue } from "@/api/variables";

/** Where a variable has a value: an environment by its id, or Default, whose id is null. */
export interface ValuePlace {
  id: string | null;
  name: string;
}

/** What runs outside any environment read. */
export const DEFAULT_PLACE: ValuePlace = { id: null, name: "Default" };

/** The value of `variable` in a place, null when it is not set there. */
export const valueIn = (variable: Variable, { id }: ValuePlace): VariableValue | null =>
  (id === null ? variable.default_value : variable.values[id]) ?? null;

export const TYPE_WORDS: Record<VariableType, string> = { text: "text", number: "number", boolean: "true or false" };

/** The shape the service takes a name in. */
export const VARIABLE_NAME = /^[a-z][a-z0-9_]{0,49}$/;

const NUMBER = /^([+-]?)(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i;

// A number's digits without the zeros around them, and where its point stands: alike for `1.50` and `15e-1`, whatever a double keeps of them.
function digitsOf(text: string): string | null {
  const [, sign, whole, part, exponent = "0"] = NUMBER.exec(text) ?? [];
  if (!whole && !part) return null;
  const digits = (whole + part).replace(/^0+/, "");
  const kept = digits.replace(/0+$/, "");
  if (!kept) return "0";
  return `${sign === "-" ? "-" : ""}${kept}e${Number(exponent) - part.length + digits.length - kept.length}`;
}

/** What was typed for a value as the value it is, null when it is none, or why it can't be one. */
export function readTyped(type: VariableType, typed: string | null): { value: VariableValue | null } | { problem: string } {
  if (typed === null) return { value: null };
  if (type === "text") return { value: typed };
  const text = typed.trim();
  if (type === "boolean") return { value: text === "true" ? true : text === "false" ? false : null };
  if (text === "") return { value: null };
  const digits = digitsOf(text);
  if (digits === null) return { problem: "Not a number. Write it like 1500 or 0.5." };
  if (/^[+-]?0\d/.test(text)) return { problem: "A number has no 0 in front. Use a text to keep it." };
  const value = Number(text);
  const kept = digitsOf(String(value)) === digits && (!Number.isInteger(value) || Number.isSafeInteger(value));
  if (!kept) return { problem: "Too long to be kept exactly. Use a text for it." };
  return { value };
}

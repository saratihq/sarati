/** What a workspace's variables may be called and hold: one vocabulary for the table and for what refers to it. */

/** The reserved root of `{{$vars.<name>}}` — persisted in saved workflows, so renaming it is a data migration. */
export const VARS_ROOT = '$vars';

/** What a variable holds, in every environment alike. */
export const VARIABLE_TYPES = ['text', 'number', 'boolean'] as const;

export type VariableType = (typeof VARIABLE_TYPES)[number];

/** A value that is set; an empty text is one. */
export type VariableValue = string | number | boolean;

/** A variable one step of a workflow reads. */
export interface VariableUse {
  name: string;
  node_id: string;
  node_name: string;
}

/** The most variables one workspace has. */
export const MAX_VARIABLES = 100;

/** The most characters a text holds. */
export const MAX_VARIABLE_TEXT = 1_000;

/** A variable's name, as the table's check has it. */
export const VARIABLE_NAME_SHAPE = /^[a-z][a-z0-9_]{0,49}$/;

/** What a name must look like, for a person. */
export const VARIABLE_NAME_RULE =
  "A variable's name starts with a small letter and has only small letters, digits and _, 50 characters at most.";

// A NUL or half of a character pair, neither of which jsonb takes.
const UNSAVABLE = /\0|\p{Cs}/u;

const HOLDS: Record<VariableType, string> = {
  text: 'a text',
  number: 'a number',
  boolean: 'true or false',
};

/** Why `value` can't be the value of a variable of `type`, as the end of a sentence about it, or null when it can. */
export function valueRefusal(type: VariableType, value: unknown): string | null {
  const jsType = type === 'text' ? 'string' : type;
  if (typeof value !== jsType || (typeof value === 'number' && !Number.isFinite(value))) {
    return `must be ${HOLDS[type]}`;
  }
  if (typeof value !== 'string') return null;
  // Counted as people count, where an emoji is one character.
  const length = [...value].length;
  if (length > MAX_VARIABLE_TEXT) {
    return `can have at most ${MAX_VARIABLE_TEXT} characters, and this one has ${length}`;
  }
  return UNSAVABLE.test(value) ? "has a character that can't be saved" : null;
}

import { cutText } from './whole-json';

const MAX_CHARS = 200;
const MAX_NAME_CHARS = 80;

/** `text`, or as much of its start as `max` characters hold, with an ellipsis. */
export const cut = (text: string, max = MAX_CHARS): string =>
  text.length <= max ? text : `${cutText(text, max - 1)}…`;

/** The start of a step's name, as words about the step and lists that repeat it give it. */
export const nameSaid = (name: string): string => cut(name, MAX_NAME_CHARS);
